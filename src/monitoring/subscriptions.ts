const eventTypes = ['commit', 'sync', 'identity', 'account', 'info'] as const
type EventType = (typeof eventTypes)[number]
type Totals = { events: Record<EventType, number>; ops: number }

function load(ctx: DurableObjectState): Totals {
  return (
    ctx.storage.kv.get<Totals>('subscriptionMetrics') ?? {
      events: { commit: 0, sync: 0, identity: 0, account: 0, info: 0 },
      ops: 0,
    }
  )
}

export function readSubscriptionMetrics(ctx: DurableObjectState) {
  return { ...load(ctx), subscribers: ctx.getWebSockets().length }
}

export function enabled(env: Env) {
  return !!env.PDS_METRICS_SECRET && env.PDS_METRICS_SECRET.length >= 32
}

export function subscriptionBatch(ctx: DurableObjectState, env: Env) {
  if (!enabled(env)) return
  let batch: Totals
  try {
    batch = load(ctx)
  } catch {
    console.warn('Unable to read subscription counters')
    return
  }
  let dirty = false
  return {
    emitted(type: string, ops = 0) {
      if (!eventTypes.includes(type as EventType)) return
      batch.events[type as EventType]++
      if (type === 'commit') batch.ops += ops
      dirty = true
    },
    flush() {
      if (!dirty) return
      try {
        ctx.storage.kv.put('subscriptionMetrics', batch)
      } catch {
        // The repository event was already delivered. A metrics failure
        // must not make its caller retry the sequence operation.
        console.warn('Unable to update subscription counters')
      }
      dirty = false
    },
  }
}
