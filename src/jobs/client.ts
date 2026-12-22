import type { AppContext } from '@atproto/pds'
import type { SpacesMigrationPublisherState } from 'pds-upstream/spaces-migration/publisher.js'
import { runtime } from '../runtime'

export type Job = 'notifications' | 'sweep' | 'publisher' | 'deletions'

export function enabled(env: Env, job: Job) {
  if (env.PDS_MAINTENANCE_MODE) return false
  if (job === 'notifications' || job === 'deletions') return true
  return (
    (env.PDS_SPACES_MIGRATION ?? 'enabled') === 'enabled' &&
    !(job === 'publisher' && env.PDS_ENTRYWAY_URL)
  )
}

// Startup and cron repair missing alarms. Neither advances an already scheduled
// deadline, which would bypass publisher pacing on frequent isolate creation.
export async function ensureJobs(env: Env) {
  const names: Job[] = ['notifications', 'sweep', 'publisher', 'deletions']
  await Promise.all(
    names.filter((name) => enabled(env, name)).map((name) => env.JOBS.getByName(name).ensure()),
  )
}

export function startJobs(ctx: AppContext) {
  if (ctx.cfg.spacesMigration.state === 'enabled' && !ctx.entrywayClient) {
    ctx.spacesMigration.progress.onBump(() => wakeJob('publisher', Date.now()))
  }
  const current = runtime()
  current.waitUntil(ensureJobs(current.env))
}

export function wakeJob(name: Job, at: number) {
  const current = runtime()
  if (enabled(current.env, name)) {
    current.waitUntil(current.env.JOBS.getByName(name).ensure(at))
  }
}

export async function publisherState(fallback: SpacesMigrationPublisherState) {
  if (fallback !== 'waiting') return fallback
  return (await runtime().env.JOBS.getByName('publisher').state()) ?? fallback
}
