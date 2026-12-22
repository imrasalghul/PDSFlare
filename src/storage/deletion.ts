import { type DidString, ensureValidDid } from '@atproto/syntax'
import { enabled } from '../monitoring/subscriptions'
import type { BlobOperations } from './blob-operations'

// Matches AccountDeleter in @atproto/pds. The upstream request still checks
// account state, hides the store, sequences its tombstone and removes the
// directory rows. A separate alarm owns physical removal.
export const removalDelay = 10 * 60_000
const retry = 60_000
export type HiddenStore = { did: DidString; incarnation: string; hiddenAt: number }
export type DirectoryFence = { did: string; incarnation: string }

// Only the directory indexes outstanding work. A hidden actor's own durable
// marker and alarm are authoritative even if index registration fails.
export function prepareDeletionIndex(sql: SqlStorage) {
  sql.exec(`CREATE TABLE IF NOT EXISTS pdsflare_deletion (
    incarnation TEXT PRIMARY KEY, did TEXT NOT NULL, hiddenAt INTEGER NOT NULL)`)
}

export function indexHidden(sql: SqlStorage, { did, incarnation, hiddenAt }: HiddenStore) {
  sql.exec('INSERT OR IGNORE INTO pdsflare_deletion VALUES (?,?,?)', incarnation, did, hiddenAt)
  return sql.exec('SELECT 1 FROM actor WHERE did=?', did).toArray().length > 0
}

export function deletionPage(sql: SqlStorage, after: string) {
  return sql
    .exec<HiddenStore>(
      'SELECT * FROM pdsflare_deletion WHERE incarnation>? ORDER BY incarnation LIMIT 25',
      after,
    )
    .toArray()
}

export function rejectPendingBackup(sql: SqlStorage) {
  if (sql.exec('SELECT 1 FROM pdsflare_deletion LIMIT 1').toArray().length) {
    throw new Error('Drain pending account deletions before backup')
  }
}

export class ActorDeletion {
  // One actor Durable Object serializes the claim. A crash loses this claim
  // but keeps the hidden marker and the independent directory repair index.
  private removing = false
  constructor(
    private readonly ctx: DurableObjectState,
    private readonly env: Env,
    private readonly blobs: BlobOperations,
  ) {}

  get hidden() {
    return this.ctx.storage.kv.get<HiddenStore>('hidden')
  }

  get blocked() {
    return this.removing || !!this.hidden
  }

  private async schedule(at: number) {
    const current = await this.ctx.storage.getAlarm()
    if (current === null || current > at) await this.ctx.storage.setAlarm(at)
  }

  async hide(did: string, incarnation: string, bump: () => void) {
    ensureValidDid(did)
    if (this.env.PDS_MAINTENANCE_MODE) throw new Error('Account deletion is paused')
    // Arm first. If scheduling fails, the request can safely retry without
    // leaving an unreachable store. Recheck after every remote operation.
    await this.schedule(Date.now() + removalDelay)
    if (this.removing || this.ctx.storage.kv.get('incarnation') !== incarnation) {
      throw new Error('Actor store changed during deletion')
    }
    let marker = this.hidden
    if (!marker) {
      marker = { did, incarnation, hiddenAt: Date.now() }
      this.ctx.storage.transactionSync(() => {
        this.ctx.storage.kv.put('hidden', marker)
        bump()
      })
    }
    await this.env.DB.getByName('directory').recordDeletion(marker)
    if (this.hidden?.incarnation !== incarnation)
      throw new Error('Actor store changed during deletion')
    return marker
  }

  async sweep(incarnation: string, immediate = false) {
    if (this.removing) return false
    const marker = this.hidden
    const directory = this.env.DB.getByName('directory')
    if (marker?.incarnation !== incarnation) {
      // Physical removal committed but the final acknowledgement was lost.
      // Never touch a later store or its objects from this stale listing.
      if (!this.env.PDS_MAINTENANCE_MODE) await directory.finishDeletion(incarnation)
      return false
    }
    if (this.env.PDS_MAINTENANCE_MODE) {
      await this.schedule(Date.now() + retry)
      return false
    }
    if (!immediate && Date.now() < marker.hiddenAt + removalDelay) {
      await this.schedule(marker.hiddenAt + removalDelay)
      return false
    }
    this.removing = true
    try {
      // An R2 failure may last longer than platform alarm retries.
      await this.schedule(Date.now() + retry)
      if (!(await directory.available())) return false
      if (await directory.recordDeletion(marker)) {
        this.metric('stuck')
        console.warn('A hidden store still has an account. Retry its deletion.')
        return false
      }
      // No new operation can enter this incarnation while hidden. Drain
      // copies and their retries before deleting all three R2 prefixes.
      while (this.blobs.busy) await this.blobs.busy
      await this.blobs.run(this.ctx, this.env.BLOBS, marker.did, { kind: 'purge' }, () => {})
      // Once this returns, no repeated tombstone from this store can
      // remove the history of another account reusing the same DID.
      await this.env.DB.getByName('sequencer').retireActor(incarnation)
      await this.ctx.storage.deleteAll()
      await directory.finishDeletion(incarnation)
      this.metric('completed')
      return true
    } catch (error) {
      this.metric('failure')
      throw error
    } finally {
      this.removing = false
    }
  }

  private metric(kind: 'completed' | 'failure' | 'stuck') {
    if (!enabled(this.env)) return
    this.ctx.waitUntil(
      this.env.METRICS.getByName('pds')
        .observe([{ name: 'account_deletion_' + kind + '_total', labels: '', value: 1, bucket: 0 }])
        .catch(() => {}),
    )
  }
}
