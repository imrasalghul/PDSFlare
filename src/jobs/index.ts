import { withNamespaces } from '../runtime'
import { DurableObject } from 'cloudflare:workers'
import { AppContext } from '@atproto/pds'
import { toDatetimeString, type DidString } from '@atproto/syntax'
import { getDb } from 'pds-upstream/account-manager/db/index.js'
import { SpacesMigrationProgress } from 'pds-upstream/spaces-migration/progress.js'
import type { SpacesMigrationPublisherState } from 'pds-upstream/spaces-migration/publisher.js'
import { configuration } from '../index'
import { withRuntime } from '../runtime'
import { enabled, type Job } from './client'

export { ensureJobs, startJobs } from './client'

const minute = 60_000
// Upstream's statsAdjustment uses each DID as two bound parameters.
const seedPageSize = 40

// Independent named objects prevent slow PLC writes from holding up store
// migration or notification delivery. All account facts, leases and retries
// remain in the upstream tables and participate in native backups.
export class Jobs extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, withNamespaces(env, ctx.exports))
  }
  private readonly kv = this.ctx.storage.kv
  private readonly directory = getDb('directory')
  private app?: AppContext
  private running = false
  private seeded = false

  private get job(): Job {
    const name = this.ctx.id.name ?? this.kv.get<string>('name')
    if (
      name === 'notifications' ||
      name === 'sweep' ||
      name === 'publisher' ||
      name === 'deletions'
    )
      return name
    throw new Error('Unknown background job')
  }

  state() {
    return this.kv.get<SpacesMigrationPublisherState>('state')
  }

  async ensure(at?: number) {
    if (!enabled(this.env, this.job)) return
    if (!this.kv.get('name')) this.kv.put('name', this.job)
    await this.ctx.blockConcurrencyWhile(async () => {
      const alarm = await this.ctx.storage.getAlarm()
      if (at === undefined && (this.running || alarm !== null)) return
      const due = Math.max(Date.now(), at ?? 0)
      if (alarm === null || due < alarm) await this.ctx.storage.setAlarm(due)
    })
  }

  async alarm() {
    if (!enabled(this.env, this.job)) return
    this.running = true
    try {
      // An alarm can outlive the request and even the deployment that armed
      // it. Never touch account data while an interrupted restore is fenced.
      if (!(await this.env.DB.getByName('directory').available())) return
      const delay = await withRuntime(this.env, this.ctx, async () => {
        switch (this.job) {
          case 'sweep':
            return this.sweep()
          case 'publisher':
            return this.publish()
          case 'notifications':
            return this.notify()
          case 'deletions':
            return this.deletions()
        }
      })
      // A bump or a newly queued notification during this turn may already
      // have set an earlier alarm. Do not overwrite it with the idle poll.
      await this.ensure(Date.now() + delay)
    } finally {
      this.running = false
    }
  }

  private async context() {
    // Avoid constructing the PDS or loading a KMS key on idle polls.
    return (this.app ??= await AppContext.fromEnv(configuration(this.env)))
  }

  // Each hidden store has its own alarm. The directory index repairs a
  // missing alarm and a lost final acknowledgement without enumerating
  // every actor. A separate job also runs when Spaces migration is off.
  private async deletions() {
    const cursor = this.kv.get<string>('after')
    const page = await this.env.DB.getByName('directory').listDeletions(cursor)
    for (const marker of page) {
      try {
        await this.env.DB.getByName('actor:' + marker.did).removeHidden(marker.incarnation)
      } catch {
        console.warn('Account data removal deferred to the next sweep')
      }
      this.kv.put('after', marker.incarnation)
    }
    if (page.length) return 0
    this.kv.delete('after')
    return minute
  }

  private async seed() {
    const after = this.kv.get<DidString>('after')
    let query = this.directory.db
      .selectFrom('actor')
      .select('actor.did')
      .where('actor.kemKeyState', 'is', null)
      .where(({ not, exists, selectFrom }) =>
        not(exists(selectFrom('spaces_migration').select('did').whereRef('did', '=', 'actor.did'))),
      )
      .orderBy('actor.did')
      .limit(seedPageSize)
    if (after) query = query.where('actor.did', '>', after)
    const rows = await query.execute()
    if (rows.length) {
      const progress = new SpacesMigrationProgress(this.directory)
      const added = await progress.seedBatch(rows.map((row) => row.did))
      if (added && enabled(this.env, 'publisher')) {
        await this.env.JOBS.getByName('publisher').ensure(Date.now())
      }
    }
    if (rows.length === seedPageSize) {
      this.kv.put('after', rows.at(-1)!.did)
    } else {
      this.kv.delete('after')
      this.seeded = true
    }
  }

  private async sweep() {
    if (!this.seeded) {
      await this.seed()
      if (!this.seeded) return 0
    }
    const pending = await this.directory.db
      .selectFrom('spaces_migration')
      .select('did')
      .where('storeMigratedAt', 'is', null)
      .where('sweepNextAttemptAt', '<=', toDatetimeString(Date.now()))
      .executeTakeFirst()
    if (!pending) return minute

    const { sweep } = (await this.context()).spacesMigration
    sweep['seeded'] = true
    // Bound each alarm. Honor sub-second pacing without starting a fresh
    // alarm for every local actor when sweeping a large import.
    for (let i = 0; ; i++) {
      const delay = await sweep['step']()
      if (i === 9 || delay > 100 || sweep.state === 'idle') return delay
      if (delay > 0) await new Promise((resolve) => setTimeout(resolve, delay))
    }
  }

  private async publish() {
    const until = this.kv.get<number>('plcBackoffUntil') ?? 0
    if (until > Date.now()) return until - Date.now()

    const progress = new SpacesMigrationProgress(this.directory)
    const saved = await this.directory.db
      .selectFrom('spaces_migration_state')
      .select('publishStartAt')
      .where('id', '=', 1)
      .executeTakeFirst()
    const startAt = saved
      ? Date.parse(saved.publishStartAt)
      : await progress.publishStartAt(
          configuration(this.env).spacesMigrationJitterWindowMs ?? 0,
          Date.now(),
        )
    const now = Date.now()
    let query = this.directory.db
      .selectFrom('spaces_migration')
      .select('did')
      .where('kemPublishedAt', 'is', null)
      .where('unpublishableReason', 'is', null)
      .where('nextAttemptAt', '<=', toDatetimeString(now))
    if (now < startAt) query = query.where('priority', '=', 1)
    if (!(await query.executeTakeFirst())) {
      this.kv.put('state', now < startAt ? 'waiting' : 'idle')
      return now < startAt ? Math.min(minute, startAt - now) : minute
    }

    const { publisher } = (await this.context()).spacesMigration
    publisher['startAt'] = startAt
    publisher['plcBackoffs'] = this.kv.get<number>('plcBackoffs') ?? 0
    publisher['plcBackoffUntil'] = until
    this.kv.put('state', 'running')
    const delay = await publisher['step']()
    this.ctx.storage.transactionSync(() => {
      this.kv.put('state', publisher.state)
      this.kv.put('plcBackoffs', publisher['plcBackoffs'])
      this.kv.put('plcBackoffUntil', publisher['plcBackoffUntil'])
    })
    return Math.max(delay, publisher['plcBackoffUntil'] - Date.now())
  }

  private async nextRetry() {
    const [repo, syncer] = await Promise.all([
      this.directory.db
        .selectFrom('space_notification_retry')
        .select('retryAt')
        .orderBy('retryAt')
        .executeTakeFirst(),
      this.directory.db
        .selectFrom('space_syncer_notification_retry')
        .select('retryAt')
        .orderBy('retryAt')
        .executeTakeFirst(),
    ])
    return Math.min(repo?.retryAt ?? Infinity, syncer?.retryAt ?? Infinity)
  }

  private async notify() {
    const due = await this.nextRetry()
    if (due > Date.now()) return Math.min(minute, due - Date.now())
    const notifications = (await this.context()).spaceNotifications
    // One stable lease owner per namespace survives DO hibernation. The
    // original conditional SQL still respects an imported, unexpired lease.
    Object.assign(notifications, { owner: this.ctx.id.toString() })
    await notifications['retry']()
    const next = await this.nextRetry()
    if (next > Date.now()) return Math.min(minute, next - Date.now())
    const lease = await this.directory.db
      .selectFrom('space_notification_lease')
      .select(['owner', 'expiresAt'])
      .where('id', '=', 1)
      .executeTakeFirst()
    if (lease && lease.owner !== this.ctx.id.toString())
      return Math.max(1, lease.expiresAt - Date.now())
    return 0
  }
}
