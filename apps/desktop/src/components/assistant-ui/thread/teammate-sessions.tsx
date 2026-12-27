import { PROFILE_ID_ARG_RE } from '@hermes/shared/profile-id'
import { useStore } from '@nanostores/react'

import { useComposerScope } from '@/app/chat/composer/scope'
import { type SessionView, useSessionView } from '@/app/chat/session-view'
import { openSession } from '@/app/open-session'
import { Button } from '@/components/ui/button'
import { translateNow, useI18n } from '@/i18n'
import { ArrowUpRight } from '@/lib/icons'
import { toolResultRecord } from '@/lib/tool-result-metadata'
import { useStoresSelector } from '@/lib/use-session-slice'
import { notify } from '@/store/notifications'
import {
  $activeSessionId,
  $selectedStoredSessionId,
  $sessionOwnerHintsVersion,
  $sessions,
  getSessionOwnerHints,
  lineageAliases,
  ownerLookupSessionRows,
  sessionMatchesStoredId
} from '@/store/session'
import { $focusedStoredSessionId } from '@/store/session-focus'
import { isSessionOwnerRoute, type SessionOwnerRoute, type SessionOwnerScope } from '@/store/session-request-router'
import { $runtimeSessionOwnersVersion, runtimeSessionOwner } from '@/store/session-runtime-owners'
import { $sessionStates, $sessionTiles, type SessionTile } from '@/store/session-states'
import { sameSessionOwner } from '@/store/session-tile-identity'
import type { SessionInfo } from '@/types/hermes'

export interface TeammateSession {
  sourceProfile: string
  sourceId: string
  profile: string
  sessionId: string
  title: string
}

const ADMITTED = new Set(['queued', 'claimed', 'settled'])

function admittedLocally(record: Record<string, unknown>): boolean {
  return (
    !record.error &&
    !record.peer &&
    !record.remote &&
    !record.relay &&
    !record.connection_id &&
    typeof record.status === 'string' &&
    ADMITTED.has(record.status)
  )
}

function readTeammateSession(entry: Record<string, unknown>): TeammateSession | undefined {
  if (
    !entry ||
    !admittedLocally(entry) ||
    typeof entry.source_session_id !== 'string' ||
    !entry.source_session_id.trim() ||
    typeof entry.source_profile !== 'string' ||
    !entry.source_profile.trim() ||
    typeof entry.delivery_id !== 'string' ||
    !/^[a-f0-9]{64}$/.test(entry.delivery_id) ||
    typeof entry.session_id !== 'string' ||
    !/^local-[a-f0-9]{64}$/.test(entry.session_id) ||
    typeof entry.session_profile !== 'string' ||
    !PROFILE_ID_ARG_RE.test(entry.session_profile)
  ) {
    return
  }

  return {
    sourceProfile: entry.source_profile,
    sourceId: entry.source_session_id,
    profile: entry.session_profile,
    sessionId: entry.session_id,
    title: typeof entry.session_title === 'string' ? entry.session_title.trim() : ''
  }
}

/** Only an admitted new-session receipt is a link. Never infer ownership from a display
 *  handle, a requested title, assistant prose or a tool preview. Old receipts stay inert. */
export function teammateSessions(content: unknown): TeammateSession[] | undefined {
  if (!Array.isArray(content)) {
    return
  }

  let sessions: TeammateSession[] | undefined

  for (const part of content) {
    if (part?.type !== 'tool-call' || part.toolName !== 'message_agent' || part.isError || part.resultTruncated) {
      continue
    }

    if (part.toolResultMetadata?.error || (part.storedResultToolName && part.storedResultToolName !== part.toolName)) {
      continue
    }

    if (typeof part.args?.new_session !== 'string' || !part.args.new_session.trim() || part.args.cancel) {
      continue
    }

    const result = toolResultRecord({ result: part.result })

    if (!admittedLocally(result)) {
      continue
    }

    for (const entry of Array.isArray(result.fan_out) ? result.fan_out : [result]) {
      const session = readTeammateSession(entry)

      if (session) {
        sessions ??= []
        sessions.push(session)
      }
    }
  }

  return sessions
}

// Neither a legacy profile alone nor a missing profile normalized to "default" proves ownership.
function exactOwner(owner: SessionOwnerScope, route: SessionOwnerRoute): boolean {
  return isSessionOwnerRoute(owner) && !!owner.profile?.trim() && sameSessionOwner(owner, route)
}

// A pinned tile can predate a resume, and a resumed chat can predate its first event.
// All available bindings must agree; a recycled runtime must never vouch for a different chat.
function bindingMatches(id: string, runtime: string | null | undefined, route: SessionOwnerRoute, tile?: SessionTile) {
  const state = runtime ? $sessionStates.get()[runtime] : undefined
  const event = runtimeSessionOwner(runtime)

  return (
    (!tile?.ownerProfile || tile.ownerProfile === route.profile) &&
    (!state || state.storedSessionId === id) &&
    (!state?.owner || exactOwner(state.owner, route)) &&
    (!event || exactOwner(event, route)) &&
    exactOwner(tile?.ownerRoute ?? event ?? state?.owner, route)
  )
}

// An old receipt may name a prior segment, but only a projected, owner-stamped
// lineage can connect it to the current chat. Never follow a title or a bare alias.
function ownedLineage(id: string, route: SessionOwnerRoute, rows: SessionInfo[]) {
  const aliases = lineageAliases(id, rows)
  let tip = id

  for (const row of rows) {
    if (!aliases.some(alias => sessionMatchesStoredId(row, alias))) {
      continue
    }

    if (
      row._connection_conflict ||
      row.connection_id !== route.connectionId ||
      row.profile !== route.profile ||
      !aliases.includes(row.id)
    ) {
      return
    }

    if (row.id !== id && sessionMatchesStoredId(row, id)) {
      if (tip !== id && tip !== row.id) {
        return
      }

      tip = row.id
    }
  }

  if (aliases.some(alias => getSessionOwnerHints(alias).some(owner => !exactOwner(owner, route)))) {
    return
  }

  return { aliases, tip }
}

// Classic may focus an open surface by bare id, and read markers are shared by
// every segment. Check even closed/background bindings before touching either.
function destinationId(id: string, route: SessionOwnerRoute, rows: SessionInfo[]) {
  const family = ownedLineage(id, route, rows)

  if (!family) {
    return
  }

  const { aliases, tip } = family
  const main = $selectedStoredSessionId.get()
  const tiles = $sessionTiles.get().filter(tile => aliases.includes(tile.storedSessionId))

  if (
    tiles.some(
      tile => tile.workspaceMode === 'bots' || !bindingMatches(tile.storedSessionId, tile.runtimeId, route, tile)
    )
  ) {
    return
  }

  if (main && aliases.includes(main) && !bindingMatches(main, $activeSessionId.get(), route)) {
    return
  }

  for (const [runtime, { storedSessionId }] of Object.entries($sessionStates.get())) {
    if (!storedSessionId || !aliases.includes(storedSessionId)) {
      continue
    }

    const tile = tiles.find(candidate => candidate.runtimeId === runtime)

    if (!bindingMatches(storedSessionId, runtime, route, tile)) {
      return
    }
  }

  const target = tiles[0]?.storedSessionId ?? (main && aliases.includes(main) ? main : tip)

  // A stale overlapping projection must not add another unchecked id at focus time.
  return lineageAliases(target, rows).every(alias => aliases.includes(alias)) ? target : undefined
}

function senderMatches(view: SessionView, parent: string, route: SessionOwnerRoute): boolean {
  if (view.$storedId.get() !== parent || view.$transcriptStoredId.get() !== parent) {
    return false
  }

  const runtime = view.$runtimeId.get()

  if (view.kind === 'primary') {
    return bindingMatches(parent, runtime, route)
  }

  const tile = $sessionTiles.get().find(item => item.storedSessionId === parent)

  return !!tile && (tile.runtimeId ?? null) === runtime && bindingMatches(parent, runtime, route, tile)
}

function openTeammate(view: SessionView, parent: string, source: SessionOwnerRoute, session: TeammateSession) {
  const rows = ownerLookupSessionRows()
  const ownerRoute = { connectionId: source.connectionId, profile: session.profile }
  const sender = ownedLineage(parent, source, rows)
  const id = destinationId(session.sessionId, ownerRoute, rows)

  if (
    !id ||
    sender?.tip !== parent ||
    !sender.aliases.includes(session.sourceId) ||
    !senderMatches(view, parent, source)
  ) {
    notify({
      kind: 'error',
      title: translateNow('desktop.sessionOwnerConflictTitle'),
      message: translateNow('desktop.sessionOwnerConflictBody')
    })

    return
  }

  try {
    // openSession is synchronous and returns void. Registration alone isn't a successful focus.
    openSession(id, () => undefined, 'tab', { ownerRoute, workspaceMode: 'sessions' })

    if ($focusedStoredSessionId.get() === id) {
      return
    }
  } catch {
    // Navigation failures and a missing pane get the same retryable, localized feedback.
  }

  notify({
    kind: 'error',
    title: translateNow('desktop.sessionOpenFailed'),
    message: translateNow('desktop.sessionUnavailable')
  })
}

/** Outside the work fold: opening the chat stays available with tool activity hidden. */
export function TeammateSessions({ sessions }: { sessions: readonly TeammateSession[] }) {
  const { t } = useI18n()
  const { connectionId, profile, profileOnly } = useComposerScope()
  const view = useSessionView()
  const parent = useStore(view.$storedId)
  const rows = useStore($sessions)
  useStore($sessionOwnerHintsVersion)
  const ownsChat = useStoresSelector(
    [
      view.$runtimeId,
      view.$storedId,
      view.$transcriptStoredId,
      $runtimeSessionOwnersVersion,
      $sessionStates,
      $sessionTiles
    ],
    () =>
      !!parent &&
      !!connectionId?.trim() &&
      !!profile &&
      !profileOnly &&
      senderMatches(view, parent, { connectionId, profile })
  )

  // A local hand-off stays on the sending chat's gateway, not whichever one is focused now.
  if (!ownsChat || !parent || !connectionId || !profile) {
    return null
  }

  const source = { connectionId, profile }
  const family = ownedLineage(parent, source, rows)

  if (family?.tip !== parent) {
    return null
  }

  const unique = new Map<string, TeammateSession | null>()

  for (const session of sessions) {
    if (session.sourceProfile !== profile || !family.aliases.includes(session.sourceId)) {
      continue
    }

    const prior = unique.get(session.sessionId)

    if (!unique.has(session.sessionId)) {
      unique.set(session.sessionId, session)
    } else if (prior?.profile !== session.profile) {
      unique.set(session.sessionId, null)
    }
  }

  const links = [...unique.values()].filter(
    (session): session is TeammateSession =>
      !!session && !family.aliases.includes(session.sessionId) && session.profile !== profile
  )

  if (!links.length) {
    return null
  }

  return (
    <div className="flex min-w-0 flex-wrap gap-2">
      {links.map(session => {
        const { sessionId, profile: owner, title } = session
        const shortId = sessionId.slice(-8)
        const name = title || t.sidebar.row.untitledChat(shortId)
        const duplicate =
          title && links.some(other => other !== session && other.profile === owner && other.title === title)
        const label = duplicate ? `${name} · ${shortId}` : name

        return (
          <Button
            aria-label={`${t.sidebar.row.openInNewTab}: ${label} (@${owner})`}
            className="min-w-0 max-w-full"
            key={sessionId}
            onClick={() => openTeammate(view, parent, source, session)}
            title={t.sidebar.row.openInNewTab}
            type="button"
            variant="outline"
          >
            <ArrowUpRight aria-hidden="true" />
            <bdi className="truncate">{label}</bdi>
            <span className="truncate text-muted-foreground">@{owner}</span>
          </Button>
        )
      })}
    </div>
  )
}
