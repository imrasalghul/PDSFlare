import { InvalidRequestError } from '@atproto/xrpc-server'
import { runtime } from '../runtime'

// A retried SQL transaction must still target the same actor store that
// supplied its keys. Keep this fence for the entire request, including
// separate SQL handles, background hooks and subsequent blob operations.
const actors = new WeakMap<object, Map<string, string>>()

export function expectedActor(did: string): string | undefined {
  return actors.get(runtime())?.get(did)
}

export function rememberActor(did: string, incarnation?: string) {
  if (!incarnation) return
  const request = runtime()
  let seen = actors.get(request)
  if (!seen) actors.set(request, (seen = new Map()))
  const old = seen.get(did)
  if (old && old !== incarnation) throw unavailableActor()
  seen.set(did, incarnation)
}

export function unavailableActor() {
  return new InvalidRequestError('Repo not found', 'NotFound')
}

export function deletionPending() {
  return new InvalidRequestError(
    'This account is still being deleted, try again later',
    'AccountDeletionPending',
  )
}
