import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'

const client = JSON.stringify(fileURLToPath(new URL('../src/jobs/client.ts', import.meta.url)))
const outbox = JSON.stringify(fileURLToPath(new URL('../src/jobs/outbox.ts', import.meta.url)))

export function jobsPlugin() {
  return {
    name: 'pds-jobs',
    setup(build) {
      build.onLoad(
        {
          filter:
            /[/\\]@atproto[/\\]pds[/\\]dist[/\\](basic-routes|space-notifications|space-policy[/\\]manager|actor-store[/\\]space[/\\]transactor|api[/\\]com[/\\]atproto[/\\]space[/\\](deleteSpace|util))\.js$/,
        },
        async ({ path }) => {
          let contents = await readFile(path, 'utf8')
          const replace = (before, after) => {
            if (!contents.includes(before)) throw new Error('Review job adapter for ' + path)
            contents = contents.replace(before, () => after)
          }
          if (path.endsWith('basic-routes.js')) {
            replace('const publisher = ctx.spacesMigration.publisher.state;', '')
            replace('let summary;', 'let summary, publisher;')
            replace(
              'await sql `select 1`.execute(ctx.accountManager.db.db);',
              'await sql `select 1`.execute(ctx.accountManager.db.db); publisher = await publisherState(ctx.spacesMigration.publisher.state);',
            )
            contents = 'import { publisherState } from ' + client + ';\n' + contents
          } else if (path.endsWith('manager.js')) {
            replace(
              'const registrations = await actorTxn.space.getNotifyRegistrations(space);',
              'await stageSyncerWrites(actorTxn.space.db.db, space, com.atproto.space.notifySpaceUpdate.spaceDeleted.$build({}), true);',
            )
            replace('return registrations;', 'return;')
            contents = 'import { stageSyncerWrites } from ' + outbox + ';\n' + contents
          } else if (path.endsWith('deleteSpace.js')) {
            replace(
              'const registrations = await ctx.spacePolicyManager.deleteSpace(ref);',
              'await ctx.spacePolicyManager.deleteSpace(ref);',
            )
            replace(
              'ctx.backgroundQueue.add(() => ctx.spaceNotifications.notifySyncers(ref, registrations, com.atproto.space.notifySpaceUpdate.spaceDeleted.$build({})));',
              '',
            )
          } else if (path.endsWith('transactor.js')) {
            // Both a new writer revision and a removal advance spaceRev. Claim
            // expired registrations as part of that same actor transaction.
            replace(
              'async recordWriter(space, did, repoRev, data) {',
              'async recordWriter(space, did, repoRev, data, claimExpiry) {',
            )
            replace(
              'async removeWriter(space, did) {',
              'async removeWriter(space, did, claimExpiry = true) {',
            )
            const result = 'return { spaceRev, prevSpaceRev };'
            if (contents.split(result).length !== 3)
              throw new Error('Review space writer transitions')
            contents = contents.replaceAll(
              result,
              () =>
                'if (claimExpiry) await stageSyncerWrites(this.db.db, space, com.atproto.space.notifySpaceUpdate.registrationExpired.$build({ spaceRev }), false); ' +
                result,
            )
            contents =
              'import { com } from "../../lexicons/index.js"; import { stageSyncerWrites } from ' +
              outbox +
              ';\n' +
              contents
          } else if (path.endsWith('util.js')) {
            // The writer set still advances during suspension. Leave the
            // lapse unclaimed until the first update after reactivation.
            replace(
              'await assertSpaceHost(ctx, ref);',
              'const hostAccount = await getSpaceHostAccount(ctx, ref);',
            )
            replace(
              'txn.space.recordWriter(space, repo, repoRev, data)',
              'txn.space.recordWriter(space, repo, repoRev, data, !hostAccount.takedownRef && !hostAccount.deactivatedAt)',
            )
            // Best-effort active registrations still use the upstream fan-out.
            replace(
              `const lapsed = await ctx.actorStore.transact(ref.spaceDid, (actorTxn) => actorTxn.space.claimLapsedNotifyRegistrations(space, now));
    if (lapsed.length > 0) {
        await ctx.spaceNotifications.notifySyncers(ref, lapsed, com.atproto.space.notifySpaceUpdate.registrationExpired.$build({
            spaceRev: update.spaceRev,
        }));
    }`,
              '',
            )
          } else {
            // One upstream batch per alarm. The durable scheduler drains more
            // due rows immediately and can resume after eviction.
            replace(
              'while (!this.abortController.signal.aborted) {',
              'if (!this.abortController.signal.aborted) {',
            )
            replace(
              "spaceLogger.warn({ err, space, repo }, 'space notification queued for retry');",
              "wakeJob('notifications', schedule.retryAt); spaceLogger.warn({ err, space, repo }, 'space notification queued for retry');",
            )
            replace(
              ': pending.doNothing();\n        }));',
              ": pending.doNothing();\n        }));\n        wakeJob('notifications', schedule.retryAt);",
            )
            contents = 'import { wakeJob } from ' + client + ';\n' + contents
          }
          return { contents, loader: 'js' }
        },
      )
    },
  }
}
