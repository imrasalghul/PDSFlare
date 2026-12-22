import { DurableObject } from 'cloudflare:workers'
import { withNamespaces } from '../runtime'
import { instruments, labels, type Sample } from './registry'

type Row = Sample & { count: number }

function render(rows: Row[]) {
  const series = new Map<string, Map<string, Row[]>>()
  for (const row of rows) {
    let group = series.get(row.name)
    if (!group) series.set(row.name, (group = new Map()))
    const points = group.get(row.labels)
    if (points) points.push(row)
    else group.set(row.labels, [row])
  }
  const lines: string[] = []
  for (const [name, group] of series) {
    const metric = instruments.get(name)
    if (!metric) continue
    lines.push(
      '# HELP ' + name + ' ' + metric.description.replaceAll('\n', ' '),
      '# TYPE ' + name + ' ' + metric.type,
    )
    for (const [tags, points] of group) {
      const dimensions = tags ? '{' + tags + '}' : ''
      const sum = points.reduce((total, point) => total + point.value, 0)
      if (metric.type !== 'histogram') {
        lines.push(name + dimensions + ' ' + sum)
        continue
      }
      const counts = new Map(points.map((row) => [row.bucket, row.count]))
      let count = 0
      for (const [i, bound] of [...metric.bounds, '+Inf'].entries()) {
        count += counts.get(i) ?? 0
        const le = (tags ? tags + ',' : '') + 'le="' + bound + '"'
        lines.push(name + '_bucket{' + le + '} ' + count)
      }
      lines.push(name + '_sum' + dimensions + ' ' + sum, name + '_count' + dimensions + ' ' + count)
    }
  }
  return lines.join('\n') + '\n'
}

export class Metrics extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, withNamespaces(env, ctx.exports))
    ctx.storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS samples (
        name TEXT, labels TEXT, bucket INTEGER, value REAL, count INTEGER,
        PRIMARY KEY (name, labels, bucket)
      )
    `)
  }

  observe(samples: Sample[]) {
    // One row update per observation. Convert disjoint buckets to cumulative
    // Prometheus buckets when scraping, keeping the write path bounded.
    this.ctx.storage.transactionSync(() => {
      for (const sample of samples) {
        if (!instruments.has(sample.name)) continue
        this.ctx.storage.sql.exec(
          `
          INSERT INTO samples VALUES (?, ?, ?, ?, 1)
          ON CONFLICT (name, labels, bucket)
          DO UPDATE SET value = value + excluded.value, count = count + 1
        `,
          sample.name,
          sample.labels,
          sample.bucket,
          sample.value,
        )
      }
    })
  }

  async scrape() {
    const sizes = await Promise.all(
      ['directory', 'sequencer', 'cache'].map(async (role) => ({
        name: 'pdsflare_database_bytes',
        labels: labels({ role }),
        bucket: 0,
        count: 1,
        value: await this.env.DB.getByName(role).databaseBytes(),
      })),
    )
    const live = await this.env.DB.getByName('sequencer').subscriberMetrics()
    const rows = this.ctx.storage.sql
      .exec<Row>('SELECT * FROM samples ORDER BY name, labels, bucket')
      .toArray()
    rows.push(...sizes)
    rows.push({
      name: 'subscribe_repos_subscribers',
      labels: '',
      value: live.subscribers,
      bucket: 0,
      count: 1,
    })
    rows.push({
      name: 'subscribe_repos_ops_total',
      labels: '',
      value: live.ops,
      bucket: 0,
      count: 1,
    })
    for (const [type, value] of Object.entries(live.events)) {
      rows.push({
        name: 'subscribe_repos_events_total',
        labels: labels({ type }),
        value,
        bucket: 0,
        count: 1,
      })
    }
    return render(rows)
  }
}
