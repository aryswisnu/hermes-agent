// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { atom } from 'nanostores'
import { afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest'

import { type ComposerScope, ComposerScopeProvider, MAIN_COMPOSER_SCOPE } from '@/app/chat/composer/scope'
import { paneMirror } from '@/app/chat/pane-mirror'
import { PRIMARY_SESSION_VIEW, type SessionView, SessionViewProvider } from '@/app/chat/session-view'
import { openSession } from '@/app/open-session'
import { group } from '@/components/pane-shell/tree/model'
import { $layoutTree, noteActiveTreeGroup, revealTreePane } from '@/components/pane-shell/tree/store'
import { registry } from '@/contrib/registry'
import { toChatMessages } from '@/lib/chat-messages'
import { createClientSessionState, toRuntimeMessage } from '@/lib/chat-runtime'
import { notify } from '@/store/notifications'
import {
  $activeSessionId,
  $selectedStoredSessionId,
  $sessions,
  $unreadFinishedSessionIds,
  _resetSessionOwnerHintsForTests,
  setSessionOwnerHint
} from '@/store/session'
import { $focusedStoredSessionId } from '@/store/session-focus'
import * as owners from '@/store/session-runtime-owners'
import { $sessionStates, $sessionTiles, closeSessionTile, saveTiles } from '@/store/session-states'
import { $shellChoice } from '@/store/shell-variant'
import { makeSessionInfo } from '@/test/session-info'

import { stubThreadEnvironment, ThreadRuntime } from '../test-utils'

import { teammateSessions, TeammateSessions } from './teammate-sessions'

import { Thread } from '.'

vi.mock('@/app/open-session', { spy: true })
vi.mock('@/store/notifications', () => ({ notify: vi.fn() }))

// Exercise the real tab and focus path without mounting the gateway-backed chat body.
beforeAll(() => {
  const dispose = registry.register({
    area: 'panes',
    data: { placement: 'main', uncloseable: true },
    id: 'workspace',
    render: () => null,
    title: 'Chat'
  })
  paneMirror({
    source: $sessionTiles,
    key: tile => tile.storedSessionId,
    prefix: 'session-tile',
    dir: tile => tile.dir,
    minWidth: '20rem',
    title: id => id,
    render: () => null,
    close: closeSessionTile
  })()

  return dispose
})

beforeEach(() => {
  $layoutTree.set(group(['workspace'], { id: 'main' }))
  $selectedStoredSessionId.set('parent')
  vi.spyOn(owners, 'runtimeSessionOwner').mockImplementation((id: string | null | undefined) =>
    id === 'source-runtime' ? source : undefined
  )
})

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  saveTiles([])
  $sessions.set([])
  $sessionStates.set({})
  $activeSessionId.set(null)
  $selectedStoredSessionId.set(null)
  $unreadFinishedSessionIds.set([])
  _resetSessionOwnerHintsForTests({ storage: true })
  $layoutTree.set(null)
  noteActiveTreeGroup(null)
  $shellChoice.set(null)
  vi.clearAllMocks()
})

const ack = {
  delivery_id: 'a'.repeat(64),
  session_id: `local-${'1'.repeat(64)}`,
  session_profile: 'default',
  source_profile: 'sender',
  source_session_id: 'parent',
  session_title: 'Review',
  status: 'queued',
  to: '@hermes'
}
const call = (result: unknown) => ({
  type: 'tool-call',
  toolName: 'message_agent',
  args: { new_session: 'Review' },
  result
})
const view = {
  ...PRIMARY_SESSION_VIEW,
  $runtimeId: atom('source-runtime'),
  $storedId: atom('parent'),
  $transcriptStoredId: atom('parent')
}
const source = { connectionId: 'original', profile: 'sender' }
const scope = { ...MAIN_COMPOSER_SCOPE, ...source }
const sendingTile = { storedSessionId: 'parent', runtimeId: 'source-runtime', ownerRoute: source }
const second = { ...ack, delivery_id: 'b'.repeat(64), session_id: `local-${'2'.repeat(64)}`, session_profile: 'qa' }
const destination = { connectionId: scope.connectionId, profile: ack.session_profile }

function links(parts = [call(ack)], sessionView: SessionView = view, composer: ComposerScope = scope) {
  return (
    <SessionViewProvider value={sessionView}>
      <ComposerScopeProvider value={composer}>
        <TeammateSessions sessions={teammateSessions(parts)!} />
      </ComposerScopeProvider>
    </SessionViewProvider>
  )
}

it('opens each admitted teammate chat in its own profile, only on click, once per hand-off', () => {
  const parts = [call(JSON.stringify(ack)), call({ status: 'queued', fan_out: [ack, second, { error: 'offline' }] })]
  const { rerender } = render(links(parts))

  expect(openSession).not.toHaveBeenCalled()
  const buttons = screen.getAllByRole('button')
  expect(buttons).toHaveLength(2)
  fireEvent.click(buttons[1]!)
  fireEvent.click(buttons[0]!)
  expect(openSession).toHaveBeenNthCalledWith(1, second.session_id, expect.any(Function), 'tab', {
    workspaceMode: 'sessions',
    ownerRoute: { connectionId: 'original', profile: 'qa' }
  })
  expect(openSession).toHaveBeenNthCalledWith(2, ack.session_id, expect.any(Function), 'tab', {
    workspaceMode: 'sessions',
    ownerRoute: { connectionId: 'original', profile: 'default' }
  })

  rerender(links(parts, view, { ...scope, profileOnly: true }))
  expect(screen.queryByRole('button')).toBeNull()
})

it('does not turn text, a failed call, a plain DM or an unconfirmed destination into a chat link', () => {
  expect(
    teammateSessions([
      { type: 'text', text: JSON.stringify(ack) },
      { ...call(ack), toolName: 'terminal' },
      { ...call(ack), args: { target: 'default' } },
      { ...call(ack), isError: true },
      call('invalid json'),
      call({ ...ack, status: 'ambiguous' }),
      call({ ...ack, status: 'failed' }),
      call({ ...ack, source_profile: undefined }),
      call({ ...ack, source_profile: ' ' }),
      call({ ...ack, source_session_id: '' }),
      call({ ...ack, source_session_id: undefined }),
      call({ ...ack, peer: 'peer' }),
      call({ ...ack, relay: true }),
      call({ ...ack, remote: true }),
      { ...call(ack), resultTruncated: true },
      { ...call(ack), storedResultToolName: 'terminal' },
      { ...call(null), toolResultMetadata: ack },
      call({ ...ack, delivery_id: undefined }),
      call({ ...ack, session_profile: undefined }),
      call({ ...ack, session_profile: 'qa@other' }),
      call({ ...ack, session_id: '' })
    ])
  ).toBeUndefined()
})

it('keeps same-title chats distinct and hides a stale transcript', () => {
  const second = { ...ack, delivery_id: 'b'.repeat(64), session_id: `local-${'2'.repeat(64)}` }
  const parts = [call(ack), call(second)]
  const { rerender } = render(links(parts))

  const buttons = screen.getAllByRole('button')
  expect(buttons).toHaveLength(2)
  expect(buttons[0]!.textContent).not.toBe(buttons[1]!.textContent)
  rerender(links(parts, { ...view, $storedId: atom('other') }))
  expect(screen.queryByRole('button')).toBeNull()
})

it('rejects copied receipts and rechecks the owner of an existing tab before changing anything', () => {
  render(
    links([
      call({ ...ack, source_profile: 'other', session_title: 'Wrong profile' }),
      call({ ...ack, source_session_id: 'other', session_title: 'Wrong chat' }),
      call(ack)
    ])
  )
  const button = screen.getByRole('button')
  expect(button.textContent).toContain('Review')
  expect(button.textContent).not.toContain('Wrong')

  vi.spyOn($sessionTiles, 'get').mockReturnValue([
    { storedSessionId: ack.session_id, ownerRoute: { connectionId: 'foreign', profile: 'default' } }
  ])
  fireEvent.click(button)
  expect(openSession).not.toHaveBeenCalled()

  vi.mocked($sessionTiles.get).mockReturnValue([{ storedSessionId: ack.session_id }])
  fireEvent.click(button)
  expect(openSession).not.toHaveBeenCalled()

  vi.mocked($sessionTiles.get).mockReturnValue([])
  vi.mocked(owners.runtimeSessionOwner).mockReturnValue({ connectionId: 'foreign', profile: 'sender' })
  fireEvent.click(button)
  expect(openSession).not.toHaveBeenCalled()
})

it('checks listed owners and lineage before marking even a closed session read', () => {
  const rows = vi.spyOn($sessions, 'get')
  const match = makeSessionInfo({ id: ack.session_id, connection_id: scope.connectionId, profile: ack.session_profile })
  const foreign = { ...match, connection_id: 'other' }

  render(links())
  const button = screen.getByRole('button')

  for (const conflict of [
    [foreign],
    [match, foreign],
    [foreign, match],
    [{ ...match, _connection_conflict: true }],
    [{ ...match, connection_id: undefined }],
    [{ ...match, profile: undefined }],
    [{ ...match, profile: ' ' }],
    [{ ...match, profile: 'unrelated' }],
    [{ ...foreign, id: 'later', _lineage_root_id: ack.session_id }]
  ]) {
    rows.mockReturnValue(conflict)
    fireEvent.click(button)
    expect(openSession).not.toHaveBeenCalled()
  }

  rows.mockReturnValue([match])
  fireEvent.click(button)
  expect(openSession).toHaveBeenCalledOnce()
})

it('restores links from the bound chat before its first event; rejects stale or conflicting owners', () => {
  const runtime = 'source-runtime'
  const bound = { connectionId: 'original', profile: 'sender', targetProfile: 'sender' }
  const session = { ...createClientSessionState('parent'), owner: bound }
  vi.mocked(owners.runtimeSessionOwner).mockReturnValue(undefined)

  render(links())
  expect(screen.queryByRole('button')).toBeNull()
  act(() => {
    $sessionStates.set({ [runtime]: { ...session, storedSessionId: 'elsewhere' } })
  })
  expect(screen.queryByRole('button')).toBeNull()
  act(() => {
    $sessionStates.set({ [runtime]: session })
  })
  fireEvent.click(screen.getByRole('button'))
  expect(openSession).toHaveBeenCalledOnce()
  vi.mocked(owners.runtimeSessionOwner).mockReturnValue({ ...bound, connectionId: 'another' })
  fireEvent.click(screen.getByRole('button'))
  expect(openSession).toHaveBeenCalledOnce()
  act(() => {
    $sessionStates.set({ [runtime]: { ...session } })
  })
  expect(screen.queryByRole('button')).toBeNull()
})

it.each([true, false])('reopens the same hand-off from stored history after compression (portal: %s)', async portal => {
  stubThreadEnvironment()
  $shellChoice.set(portal)
  $layoutTree.set(group(['workspace'], { id: 'main' }))
  const receipt = { status: 'queued', fan_out: [ack, second] }
  const tool = {
    id: 'tc',
    type: 'function',
    function: { name: 'message_agent', arguments: JSON.stringify(call(ack).args) }
  }
  const messages = toChatMessages([
    { role: 'user', content: 'Ask both reviewers.', timestamp: 1 },
    { role: 'assistant', content: '', tool_calls: [tool], timestamp: 2 },
    { role: 'tool', tool_call_id: 'tc', tool_name: 'message_agent', content: JSON.stringify(receipt), timestamp: 3 },
    { role: 'assistant', content: 'Sent.', timestamp: 4 }
  ])
  $sessions.set([
    makeSessionInfo({
      id: 'current',
      profile: scope.profile,
      connection_id: scope.connectionId,
      _lineage_root_id: 'parent',
      _lineage_ids: ['parent', 'current']
    })
  ])
  $activeSessionId.set('source-runtime')
  $selectedStoredSessionId.set('current')
  $sessionStates.set({ 'source-runtime': { ...createClientSessionState('current', messages), owner: source } })
  render(
    <ComposerScopeProvider value={scope}>
      <ThreadRuntime messages={messages.map(toRuntimeMessage)}>
        <Thread />
      </ThreadRuntime>
    </ComposerScopeProvider>
  )
  const button = await screen.findByRole('button', { name: /Review \(@default\)/ })
  expect(screen.getByRole('button', { name: /Review \(@qa\)/ })).toBeTruthy()
  expect($sessionTiles.get()).toEqual([])
  fireEvent.click(button)
  fireEvent.click(button)
  expect($sessionTiles.get()).toMatchObject([{ storedSessionId: ack.session_id, ownerRoute: destination }])
  expect($focusedStoredSessionId.get()).toBe(ack.session_id)
  revealTreePane('workspace')
  expect($focusedStoredSessionId.get()).toBe('current')
  fireEvent.click(button)
  expect($focusedStoredSessionId.get()).toBe(ack.session_id)
  expect($selectedStoredSessionId.get()).toBe('current')
  expect($sessionTiles.get()).toHaveLength(1)
  expect(notify).not.toHaveBeenCalled()
})

it('only accepts a pre-compression receipt proved by the sender’s own unambiguous lineage', () => {
  const row = makeSessionInfo({
    id: 'tip',
    profile: scope.profile,
    connection_id: scope.connectionId,
    _lineage_root_id: 'root',
    _lineage_ids: ['root', 'parent', 'tip']
  })
  const tip = atom('tip')
  const current = { ...view, $storedId: tip, $transcriptStoredId: tip }
  $selectedStoredSessionId.set('tip')
  render(links(undefined, current))
  expect(screen.queryByRole('button')).toBeNull()
  for (const ambiguous of [
    { ...row, id: 'newer-tip' },
    { ...row, _connection_conflict: true },
    { ...row, connection_id: undefined },
    { ...row, profile: 'other' },
    { ...row, connection_id: 'other' }
  ]) {
    act(() => $sessions.set([ambiguous]))
    expect(screen.queryByRole('button')).toBeNull()
  }
  act(() => $sessions.set([row]))
  const button = screen.getByRole('button')
  fireEvent.click(button)
  expect($focusedStoredSessionId.get()).toBe(ack.session_id)
  const twin = { ...row, id: 'parent', connection_id: 'another' }
  vi.spyOn($sessions, 'get').mockReturnValue([row, twin])
  fireEvent.click(button)
  expect(openSession).toHaveBeenCalledOnce()
  expect(notify).toHaveBeenCalledOnce()
})

it('rechecks the sending tile against the transcript binding, not just its pinned route', () => {
  $sessionTiles.set([sendingTile])
  render(links(undefined, { ...view, kind: 'tile' }))
  const button = screen.getByRole('button')
  const states = vi.spyOn($sessionStates, 'get')
  const state = { ...createClientSessionState('parent'), owner: source }
  for (const stale of [
    { ...state, storedSessionId: 'other' },
    { ...state, owner: destination }
  ]) {
    states.mockReturnValue({ 'source-runtime': stale })
    fireEvent.click(button)
    expect(openSession).not.toHaveBeenCalled()
  }
  states.mockReturnValue({ 'source-runtime': state })
  fireEvent.click(button)
  expect(openSession).toHaveBeenCalledOnce()
})

it('does not rebind a tile when a recycled runtime or its owner contradicts the destination', () => {
  $sessionTiles.set([{ storedSessionId: ack.session_id, ownerRoute: destination, runtimeId: 'target' }])
  $unreadFinishedSessionIds.set([ack.session_id])
  render(links())
  const button = screen.getByRole('button')
  const state = { ...createClientSessionState(ack.session_id), owner: destination }
  for (const stale of [
    { ...state, storedSessionId: 'other' },
    { ...state, owner: { ...destination, connectionId: 'other' } },
    { ...state, owner: { ...destination, profile: '' } },
    { ...state, owner: { ...destination, targetProfile: 'other' } }
  ]) {
    act(() => $sessionStates.set({ target: stale }))
    fireEvent.click(button)
    expect(openSession).not.toHaveBeenCalled()
    expect($unreadFinishedSessionIds.get()).toEqual([ack.session_id])
  }
  act(() => $sessionStates.set({ target: state }))
  fireEvent.click(button)
  expect($focusedStoredSessionId.get()).toBe(ack.session_id)
})

it('protects background bindings and owner hints for every segment of a compressed destination', () => {
  const foreign = { ...destination, connectionId: 'another' }
  $sessions.set([
    makeSessionInfo({
      id: 'tip',
      _lineage_root_id: ack.session_id,
      _lineage_ids: [ack.session_id, 'middle', 'tip'],
      connection_id: destination.connectionId,
      profile: destination.profile
    })
  ])
  $unreadFinishedSessionIds.set(['middle'])
  $sessionStates.set({ hidden: { ...createClientSessionState('middle'), owner: foreign } })
  render(links())
  const button = screen.getByRole('button')
  fireEvent.click(button)
  expect(openSession).not.toHaveBeenCalled()
  act(() => $sessionStates.set({}))
  act(() => setSessionOwnerHint('tip', foreign))
  fireEvent.click(button)
  expect(openSession).not.toHaveBeenCalled()
  expect($unreadFinishedSessionIds.get()).toEqual(['middle'])
  act(() => _resetSessionOwnerHintsForTests({ storage: true }))
  fireEvent.click(button)
  expect($focusedStoredSessionId.get()).toBe('tip')
  expect($unreadFinishedSessionIds.get()).toEqual([])
})

it('never fronts a main selection still painting a different conversation', () => {
  $sessionTiles.set([sendingTile])
  $selectedStoredSessionId.set(ack.session_id)
  $activeSessionId.set('switching')
  $sessionStates.set({ switching: { ...createClientSessionState('old'), owner: destination } })
  vi.mocked(owners.runtimeSessionOwner).mockImplementation(id => (id === 'switching' ? destination : source))
  render(links(undefined, { ...view, kind: 'tile' }))
  fireEvent.click(screen.getByRole('button'))
  expect(openSession).not.toHaveBeenCalled()
  expect(notify).toHaveBeenCalledOnce()
})

it.each([true, false])('fronts an already resumed main chat before its first event (portal: %s)', portal => {
  $shellChoice.set(portal)
  $sessionTiles.set([sendingTile])
  $selectedStoredSessionId.set(ack.session_id)
  $activeSessionId.set('idle')
  $sessionStates.set({ idle: { ...createClientSessionState(ack.session_id), owner: destination } })
  $layoutTree.set(group(['workspace', 'session-tile:parent'], { id: 'main' }))
  revealTreePane('session-tile:parent')
  noteActiveTreeGroup('main')
  render(links(undefined, { ...view, kind: 'tile' }))
  expect($focusedStoredSessionId.get()).toBe('parent')
  fireEvent.click(screen.getByRole('button'))
  expect($focusedStoredSessionId.get()).toBe(ack.session_id)
  expect($sessionTiles.get()).toHaveLength(1)
  expect(notify).not.toHaveBeenCalled()
})

it.each(['ignored', 'thrown'])('reports navigation failure (%s) and lets the user retry', failure => {
  vi.mocked(openSession).mockImplementationOnce(() => {
    if (failure === 'thrown') {
      throw new Error('navigation failed')
    }
  })
  render(links())
  const button = screen.getByRole('button')
  fireEvent.click(button)
  expect(notify).toHaveBeenCalledWith(expect.objectContaining({ kind: 'error' }))
  fireEvent.click(button)
  expect($focusedStoredSessionId.get()).toBe(ack.session_id)
  expect(notify).toHaveBeenCalledOnce()
})
