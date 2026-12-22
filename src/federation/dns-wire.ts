import { Buffer } from 'node:buffer'
import * as packet from 'dns-packet'

export async function readBackupTxt(
  readable: ReadableStream<Uint8Array>,
  id: number,
  name: string,
) {
  const reader = readable.getReader()
  // TCP can split even the two-byte length prefix. One DNS message is
  // bounded by its unsigned 16-bit length.
  const frame = Buffer.alloc(65537)
  let used = 0
  try {
    while (used < 2 || used < frame.readUInt16BE(0) + 2) {
      const { value, done } = await reader.read()
      if (done) throw new Error('Incomplete DNS response')
      frame.set(value, used)
      used += value.byteLength
    }
  } finally {
    reader.releaseLock()
  }
  return parseAnswers(frame.subarray(2, frame.readUInt16BE(0) + 2), id, name)
}

function parseAnswers(bytes: Buffer, id: number, name: string) {
  const message = packet.decode(bytes)
  const question = message.questions?.[0]
  const flags = message.flags ?? 0
  if (
    message.id !== id ||
    message.type !== 'response' ||
    message.flag_tc ||
    (flags & 0x780f) !== 0 ||
    message.questions?.length !== 1 ||
    question?.type !== 'TXT' ||
    question.class !== 'IN' ||
    question.name.toLowerCase() !== name.toLowerCase()
  )
    throw new Error('Invalid backup DNS response')

  const answers = message.answers ?? []
  let owner = name.toLowerCase()
  const aliases = new Map<string, string>()
  for (const answer of answers) {
    if (answer.type === 'CNAME' && answer.class === 'IN') {
      aliases.set(answer.name.toLowerCase(), answer.data.toLowerCase())
    }
  }
  const visited = new Set<string>()
  while (aliases.has(owner)) {
    if (visited.has(owner)) throw new Error('Circular backup DNS response')
    visited.add(owner)
    owner = aliases.get(owner)!
  }
  const records: string[][] = []
  for (const answer of answers) {
    if (answer.type === 'TXT' && answer.class === 'IN' && answer.name.toLowerCase() === owner) {
      const chunks = Array.isArray(answer.data) ? answer.data : [answer.data]
      records.push(chunks.map((part) => part.toString()))
    }
  }
  return records
}
