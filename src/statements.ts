import type { Statement } from './database'

// Durable SQLite has a 100-binding limit. Preserve the semantics of large
// Kysely IN lists without concatenating any user data into SQL.
export function fitBindings({ sql, args }: Statement): Statement[] {
  if (args.length <= 100) return [{ sql, args }]
  const insert =
    /^(insert\b[^]*?\bvalues\s*)(\(\s*\?(?:\s*,\s*\?)*\s*\))((?:\s*,\s*\(\s*\?(?:\s*,\s*\?)*\s*\))*)([^]*)$/i.exec(
      sql,
    )
  if (insert && !insert[1].includes('?')) {
    const width = insert[2].split('?').length - 1
    // An ON CONFLICT update may bind additional values. Repeat the
    // suffix bindings for each page, reserving space for them in the cap.
    const tail = insert[4].split('?').length - 1
    const suffix = args.slice(args.length - tail)
    const data = args.slice(0, args.length - tail)
    const step = Math.floor((100 - tail) / width) * width
    if (
      step <= 0 ||
      data.length % width !== 0 ||
      (1 + (insert[3].match(/\(/g)?.length ?? 0)) * width !== data.length
    )
      throw new Error('Invalid INSERT batch')
    const parts = []
    for (let i = 0; i < data.length; i += step) {
      const bindings = data.slice(i, i + step)
      parts.push({
        sql:
          insert[1] +
          Array(bindings.length / width)
            .fill(insert[2])
            .join(', ') +
          insert[4],
        args: [...bindings, ...suffix],
      })
    }
    return parts
  }
  let pos = 0
  const bindings: Statement['args'] = []
  const packed = sql.replace(/\bin\s*\(\s*\?(?:\s*,\s*\?)+\s*\)|\?/gi, (token) => {
    if (token === '?') {
      bindings.push(args[pos++])
      return token
    }
    const count = token.split('?').length - 1
    const values = args.slice(pos, pos + count)
    if (values.some((x) => x instanceof Uint8Array)) throw new Error('Unsupported binary IN clause')
    bindings.push(JSON.stringify(values))
    pos += count
    return 'in (select value from json_each(?))'
  })
  if (bindings.length > 100 || pos !== args.length)
    throw new Error('Query exceeds Durable Object parameter limit')
  return [{ sql: packed, args: bindings }]
}
