import type { PDS } from '@atproto/pds'
import { isDidString } from '@atproto/lex-schema'
import { z } from 'zod'
import { rebuildRepo } from 'pds-upstream/scripts/rebuild-repo.js'
import { rotateKeysForRepos } from 'pds-upstream/scripts/rotate-keys.js'
import { recover } from './recovery'

const did = z.string().max(2048).refine(isDidString)
const dids = z.array(did).min(1).max(25)
const concurrency = z.number().int().min(1).max(25).default(10)
const cursor = z.number().int().nonnegative().safe().default(0)
const confirm = z.literal(true)
const input = z.discriminatedUnion('command', [
  z.object({ command: z.literal('rebuild-repo'), did, confirm }).strict(),
  z.object({ command: z.literal('publish-identity'), dids }).strict(),
  z.object({ command: z.literal('publish-identity-file'), dids }).strict(),
  z.object({ command: z.literal('rotate-keys'), dids, concurrency, confirm }).strict(),
  z.object({ command: z.literal('rotate-keys-file'), dids, concurrency, confirm }).strict(),
  z
    .object({
      command: z.literal('rotate-keys-recovery'),
      after: did.optional(),
      concurrency,
      confirm,
    })
    .strict(),
  z.object({ command: z.literal('sequencer-recovery'), cursor, concurrency, confirm }).strict(),
  z.object({ command: z.literal('recovery-repair-repos'), confirm }).strict(),
])
export type Command = z.infer<typeof input>

const headers = { 'cache-control': 'no-store' }

// The entry point requires maintenance mode and authenticates the operator
// before constructing a PDS or passing through a request.
export async function operate(request: Request, pds: PDS): Promise<Response> {
  if (request.method !== 'POST') return new Response(null, { status: 405, headers })
  if (request.headers.get('content-type')?.split(';', 1)[0] !== 'application/json') {
    return new Response(null, { status: 415, headers })
  }
  const length = Number(request.headers.get('content-length'))
  if (!Number.isSafeInteger(length) || length < 1 || length > 65_536) {
    return new Response(null, { status: 413, headers })
  }
  const body = input.safeParse(await request.json().catch(() => null))
  if (!body.success)
    return Response.json({ error: 'Invalid operator command' }, { status: 400, headers })
  const { ctx } = pds
  const args = body.data
  switch (args.command) {
    case 'publish-identity':
    case 'publish-identity-file': {
      const completed = []
      const failed = []
      for (const did of args.dids) {
        try {
          await ctx.sequencer.sequenceIdentity(did)
          completed.push(did)
        } catch {
          failed.push({ did, stage: 'sequence identity' })
        }
      }
      return Response.json({ completed, failed }, { headers })
    }
    case 'rebuild-repo':
      await rebuildRepo(ctx, args.did, false)
      return Response.json({ completed: [args.did] }, { headers })
    case 'rotate-keys':
    case 'rotate-keys-file': {
      if (args.dids.some((did) => !did.startsWith('did:plc:'))) {
        return Response.json({ error: 'Rotation requires did:plc' }, { status: 400, headers })
      }
      return Response.json(await rotate(pds, args.dids, args.concurrency), { headers })
    }
    default:
      return Response.json(await recover(pds, args, rotate), { headers })
  }
}

async function rotate(pds: PDS, batch: z.infer<typeof dids>, concurrency: number) {
  const completed: z.infer<typeof dids> = []
  const failed: { did: string; stage: string }[] = []
  await rotateKeysForRepos(
    pds.ctx,
    [...new Set(batch)],
    concurrency,
    (did) => {
      completed.push(did)
    },
    (did, stage) => {
      failed.push({ did, stage })
    },
  )
  return { completed, failed }
}

export type Rotate = typeof rotate
