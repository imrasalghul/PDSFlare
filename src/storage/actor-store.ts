import type { ExportableKeypair } from '@atproto/crypto'
import type { DidString } from '@atproto/syntax'
import { InternalServerError } from '@atproto/xrpc-server'
import type { ActorStore as UpstreamActorStore } from 'pds-upstream/actor-store/actor-store.js'
import { ActorStoreReader } from 'pds-upstream/actor-store/actor-store-reader.js'
import type { ActorStoreResources } from 'pds-upstream/actor-store/actor-store-resources.js'
import { ActorStoreTransactor } from 'pds-upstream/actor-store/actor-store-transactor.js'
import { ActorStoreWriter } from 'pds-upstream/actor-store/actor-store-writer.js'
import type { ActorDb, DatabaseSchema } from 'pds-upstream/actor-store/db/index.js'
import type { ActorStoreConfig } from 'pds-upstream/config/index.js'
import { Database } from 'pds-upstream/db/index.js'
import { events } from 'pds-upstream/events.js'
import { runtime } from '../runtime'
import { R2BlobStore } from './blobs'
import { deletionPending, expectedActor, rememberActor } from './incarnation'
import {
  actorLocation,
  clearReservations,
  createActor,
  ensureKemKey,
  getReservedKey,
  loadKemKey,
  loadSigningKey,
  missingActor,
  readPlcOperation,
  reserveKey,
  savePlcOperation,
} from './keys'

export {
  type ActorSecrets,
  exportActorSecrets,
  exportReservations,
  importActorSecrets,
  importReservation,
} from './keys'

// Keep upstream's reader, writer and transactor (including repo, record,
// blob, preference and Spaces behavior). Only storage acquisition changes.
export class ActorStore implements Pick<UpstreamActorStore, keyof UpstreamActorStore> {
  readonly reservedSigningKeyDir = 'reserved_keys'
  readonly reservedKemKeyDir = 'reserved_kem_keys'
  readonly deletedDir = 'deleted'
  readonly removingDir = 'removing'

  constructor(
    public cfg: ActorStoreConfig,
    public resources: ActorStoreResources,
  ) {}

  async getLocation(did: string) {
    const dbLocation = actorLocation(did)
    return {
      directory: dbLocation,
      dbLocation,
      keyLocation: dbLocation + '/key',
      kemKeyLocation: dbLocation + '/kem_key',
    }
  }

  private actor(did: string) {
    return runtime().env.DB.getByName(actorLocation(did))
  }

  async exists(did: string) {
    const state = await this.actor(did).actorState()
    if (state.exists) rememberActor(did, state.incarnation)
    return state.exists
  }
  keypair(did: string) {
    return loadSigningKey(did)
  }
  kemKeypair(did: string) {
    return loadKemKey(did)
  }
  ensureKemKeypair(did: string) {
    return ensureKemKey(did)
  }

  async openDb(did: string): Promise<ActorDb> {
    const state = await this.actor(did).actorState()
    if (!state.exists) throw missingActor()
    if (state.unreadable) {
      events.actorStoreUnreadable(did as DidString)
      throw new InternalServerError('Actor store is unreadable')
    }
    rememberActor(did, state.incarnation)
    return Database.sqlite<DatabaseSchema>(actorLocation(did))
  }

  async isMigrated(did: string) {
    // The DO applies pending schema migrations before its first query. An
    // existing pre-Spaces actor may still have no KEM key until the sweep.
    const state = await this.actor(did).actorState()
    if (!state.exists) throw missingActor()
    rememberActor(did, state.incarnation)
    return !state.unreadable
  }

  async read<T>(did: DidString, fn: (reader: ActorStoreReader) => T | PromiseLike<T>): Promise<T> {
    await using db = await this.openDb(did)
    await using reader = new ActorStoreReader(did, db, this.resources, () => this.keypair(did))
    return await fn(reader)
  }

  async transact<T>(
    did: DidString,
    fn: (txn: ActorStoreTransactor) => T | PromiseLike<T>,
  ): Promise<T> {
    const keypair = await this.keypair(did)
    await using db = await this.openDb(did)
    return await db.transaction(async (tx) => {
      await using txn = new ActorStoreTransactor(did, tx, keypair, this.resources)
      return await fn(txn)
    })
  }

  async writeNoTransaction<T>(
    did: DidString,
    fn: (writer: ActorStoreWriter) => T | PromiseLike<T>,
  ): Promise<T> {
    const keypair = await this.keypair(did)
    await using db = await this.openDb(did)
    const store = this.resources.blobstore(did)
    const resources = { ...this.resources, blobstore: () => store }
    await using writer = new ActorStoreWriter(did, db, keypair, resources)
    try {
      return await fn(writer)
    } finally {
      if (store instanceof R2BlobStore) {
        await store
          .releaseUnclaimed()
          .catch(() => console.warn('Unable to remove abandoned temporary blob'))
      }
    }
  }

  async create(did: string, keypair: ExportableKeypair, kemKeypair: ExportableKeypair) {
    if (await this.isDeleting(did)) throw deletionPending()
    await createActor(did, {
      signing: await keypair.export(),
      kem: await kemKeypair.export(),
    })
  }

  async hide(did: DidString) {
    const marker = await this.actor(did).hideActor(expectedActor(did))
    rememberActor(did, marker.incarnation)
    return this.deletedDir + '/' + did
  }

  async isDeleting(did: string) {
    const state = await this.actor(did).actorState()
    if (state.deleting) rememberActor(did, state.incarnation)
    return state.deleting
  }

  async hiddenAt(did: string) {
    const state = await this.actor(did).actorState()
    if (state.deleting) rememberActor(did, state.incarnation)
    return state.hiddenAt
  }

  async changedAt(did: string) {
    const state = await this.actor(did).actorState()
    if (state.exists) rememberActor(did, state.incarnation)
    return state.changedAt
  }

  async listHidden(): Promise<DidString[]> {
    const directory = runtime().env.DB.getByName('directory')
    const dids: DidString[] = []
    let cursor = ''
    for (;;) {
      const page = await directory.listDeletions(cursor)
      if (!page.length) return dids
      for (const marker of page) {
        dids.push(marker.did)
        cursor = marker.incarnation
      }
    }
  }

  async destroy(did: DidString) {
    // Upstream uses this immediate path to roll back a failed signup.
    await this.hide(did)
    await this.removeHidden(did)
  }

  async removeHidden(did: DidString, options?: { signal?: AbortSignal }) {
    options?.signal?.throwIfAborted()
    const actor = this.actor(did)
    const state = await actor.actorState()
    if (!state.deleting || !state.incarnation) return false
    const seen = expectedActor(did)
    if (seen && seen !== state.incarnation) return false
    return actor.removeHidden(state.incarnation, true)
  }

  async releaseAbandonedClaims() {
    // Actor claims live only for the lifetime of a single DO instance.
    // Its persistent marker survives eviction and is retried by the alarm.
  }

  reserveSigningKeypair(did?: string) {
    return reserveKey('signing', did)
  }
  reserveKemKeypair(did?: string) {
    return reserveKey('kem', did)
  }
  getReservedSigningKeypair(name: string) {
    return getReservedKey('signing', name)
  }
  getReservedKemKeypair(name: string) {
    return getReservedKey('kem', name)
  }
  clearReservedKeys(did: string, keys: { signingKey: string; kemKey: string }) {
    return clearReservations(did, keys)
  }

  storePlcOp(did: string, op: Uint8Array) {
    return savePlcOperation(did, op)
  }
  getPlcOp(did: string) {
    return readPlcOperation(did)
  }
  clearPlcOp(did: string) {
    return savePlcOperation(did)
  }
}
