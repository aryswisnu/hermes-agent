import { ambientOwnerConnectionId } from '@/api/client'
import type { ClientSessionState } from '@/app/types'

import { primaryConnectionForProfile } from './gateway-shared-route'
import { normalizeProfileKey } from './profile'
import { getSessionOwnerHints, knownSessionOwner, ownerLookupSessionRows, sessionMatchesStoredId } from './session'
import { isSessionOwnerRoute, type SessionOwnerRoute, type SessionOwnerScope } from './session-request-router'
import { ownerProfileKey, sameSessionOwner } from './session-tile-identity'

/** A resumed tab may have its exact owner before its first event or list row.
 * Never borrow the previous chat's runtime while the selection is changing. */
export function openBindingMatches(
  storedSessionId: string,
  owner: SessionOwnerRoute,
  binding: SessionOwnerScope,
  state?: ClientSessionState
): boolean {
  let current = binding

  if (!isSessionOwnerRoute(current)) {
    const rows = ownerLookupSessionRows().filter(row => sessionMatchesStoredId(row, storedSessionId))
    const owners = new Set(rows.map(row => JSON.stringify([row.connection_id || '', normalizeProfileKey(row.profile)])))

    if (owners.size === 1) {
      current = knownSessionOwner(rows, storedSessionId) ?? current
    } else if (!current && !rows.length && !getSessionOwnerHints(storedSessionId).length) {
      return (
        state?.storedSessionId === storedSessionId &&
        isSessionOwnerRoute(state.owner) &&
        !!state.owner.profile?.trim() &&
        sameSessionOwner(state.owner, owner)
      )
    }
  }

  // A bare profile follows the primary's profile door, never a newly selected
  // remote. Keep the native local fallback for profiles without a registry id.
  const connectionId =
    typeof current === 'string'
      ? (primaryConnectionForProfile(current) ?? (ambientOwnerConnectionId() === 'local' ? 'local' : undefined))
      : current?.connectionId

  return connectionId === owner.connectionId && ownerProfileKey(current) === normalizeProfileKey(owner.profile)
}
