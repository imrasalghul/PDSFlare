import { timingSafeEqual } from 'node:crypto'
import { P256Keypair, Secp256k1Keypair } from '@atproto/crypto'
import { ensureValidDid } from '@atproto/syntax'
import { InvalidRequestError } from '@atproto/xrpc-server'
import { sql } from 'kysely'
import { Database } from 'pds-upstream/db/index.js'
import { runtime } from '../runtime'

export type ActorSecrets = {
  signing: Uint8Array
  kem?: Uint8Array
  plc?: Uint8Array
}
type Kind = 'signing' | 'kem'
type Reservation = { name: string; kind: Kind; bytes: Uint8Array }
type Sealed = Uint8Array | ArrayBuffer
type ActorRow = { signing: Sealed; kem: Sealed | null; plc: Sealed | null }
type ReservationRow = { name: string; kind: Kind; sealed: Sealed }

// Envelopes are version || 96-bit nonce || ciphertext || 128-bit GCM tag.
// Bind every value to its DID, purpose, and storage namespace. In particular
// copying a reservation to an active actor row must not yield a usable key.
const VERSION = 1
const text = new TextEncoder()

async function encryptionKey() {
  const secret = runtime().env.PDS_KEY_ENCRYPTION_SECRET
  if (typeof secret !== 'string' || !/^[0-9a-f]{64}$/i.test(secret)) {
    throw new Error('PDS_KEY_ENCRYPTION_SECRET must be a 32-byte hex key')
  }
  const bytes = Uint8Array.from({ length: 32 }, (_, i) =>
    parseInt(secret.slice(i * 2, i * 2 + 2), 16),
  )
  return crypto.subtle.importKey('raw', bytes, 'AES-GCM', false, ['encrypt', 'decrypt'])
}

function aad(name: string, purpose: string) {
  return text.encode(JSON.stringify(['PDSFlare', VERSION, purpose, name]))
}

async function seal(name: string, purpose: string, data: Uint8Array) {
  const iv = crypto.getRandomValues(new Uint8Array(12))
  const ciphertext = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv, additionalData: aad(name, purpose) },
    await encryptionKey(),
    new Uint8Array(data),
  )
  const envelope = new Uint8Array(13 + ciphertext.byteLength)
  envelope[0] = VERSION
  envelope.set(iv, 1)
  envelope.set(new Uint8Array(ciphertext), 13)
  return envelope
}

async function unseal(name: string, purpose: string, sealed: Sealed) {
  const bytes = new Uint8Array(sealed)
  if (bytes.length < 29 || bytes[0] !== VERSION) throw new Error('Invalid key envelope')
  return new Uint8Array(
    await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: bytes.slice(1, 13), additionalData: aad(name, purpose) },
      await encryptionKey(),
      bytes.slice(13),
    ),
  )
}

export function actorLocation(did: string) {
  ensureValidDid(did)
  return 'actor:' + did
}

export function missingActor() {
  return new InvalidRequestError('Repo not found', 'NotFound')
}

async function secretRow(did: string) {
  await using db = Database.sqlite(actorLocation(did))
  const { rows } = await sql<ActorRow>`
    SELECT signing, kem, plc FROM pdsflare_actor WHERE id = 1
  `.execute(db.db)
  return rows.at(0)
}

export async function loadSigningKey(did: string) {
  const row = await secretRow(did)
  if (!row) throw missingActor()
  return Secp256k1Keypair.import(await unseal(did, 'signing', row.signing))
}

export async function loadKemKey(did: string) {
  const row = await secretRow(did)
  return row?.kem
    ? P256Keypair.import(await unseal(did, 'kem', row.kem), { exportable: true })
    : undefined
}

export async function ensureKemKey(did: string) {
  const existing = await loadKemKey(did)
  if (existing) return existing
  const generated = await P256Keypair.create({ exportable: true })
  const candidate = await seal(did, 'kem', await generated.export())
  await using db = Database.sqlite(actorLocation(did))
  // One statement selects the winner for competing sweepers. Never insert a
  // new actor here, even if deletion races with the generation above.
  const { rows } = await sql<{ kem: Sealed }>`
    UPDATE pdsflare_actor SET kem = COALESCE(kem, ${candidate}) WHERE id = 1 RETURNING kem
  `.execute(db.db)
  if (!rows.length) throw missingActor()
  return P256Keypair.import(await unseal(did, 'kem', rows[0].kem), { exportable: true })
}

export async function savePlcOperation(did: string, op?: Uint8Array) {
  await using db = Database.sqlite(actorLocation(did))
  const value = op ? await seal(did, 'plc', op) : null
  const { rows } = await sql`
    UPDATE pdsflare_actor SET plc = ${value} WHERE id = 1 RETURNING id
  `.execute(db.db)
  if (op && !rows.length) throw missingActor()
}

export async function readPlcOperation(did: string) {
  const row = await secretRow(did)
  if (!row?.plc) throw Object.assign(new Error('PLC operation not found'), { code: 'ENOENT' })
  return unseal(did, 'plc', row.plc)
}

async function saveActor(did: string, value: ActorSecrets) {
  await using db = Database.sqlite(actorLocation(did))
  const signing = await seal(did, 'signing', value.signing)
  const kem = value.kem ? await seal(did, 'kem', value.kem) : null
  const plc = value.plc ? await seal(did, 'plc', value.plc) : null
  const { rows } = await sql`
    INSERT INTO pdsflare_actor (id, signing, kem, plc)
    VALUES (1, ${signing}, ${kem}, ${plc}) ON CONFLICT (id) DO NOTHING RETURNING id
  `.execute(db.db)
  return rows.length === 1
}

export async function createActor(did: string, values: ActorSecrets) {
  if (!(await saveActor(did, values))) {
    throw new InvalidRequestError('Repo already exists', 'AlreadyExists')
  }
}

// Invoked only by the authenticated migration path, never by an XRPC method.
// Import allows pre-Spaces stores without a KEM key. The sweep creates it.
export async function importActorSecrets(did: string, values: ActorSecrets) {
  await Secp256k1Keypair.import(values.signing)
  if (values.kem) await P256Keypair.import(values.kem)
  if (await saveActor(did, values)) return
  const existing = await exportActorSecrets(did)
  for (const field of ['signing', 'kem', 'plc'] as const) {
    const a = existing[field]
    const b = values[field]
    if (!a && !b) continue
    if (!a || !b || a.length !== b.length || !timingSafeEqual(a, b)) {
      throw new Error('Refusing to overwrite an existing actor secret')
    }
  }
}

export async function exportActorSecrets(did: string): Promise<ActorSecrets> {
  const row = await secretRow(did)
  if (!row) throw missingActor()
  return {
    signing: await unseal(did, 'signing', row.signing),
    kem: row.kem ? await unseal(did, 'kem', row.kem) : undefined,
    plc: row.plc ? await unseal(did, 'plc', row.plc) : undefined,
  }
}

function algorithm(kind: Kind) {
  if (kind === 'signing') return Secp256k1Keypair
  if (kind === 'kem') return P256Keypair
  throw new Error('Unknown reservation type')
}

async function readReservation(kind: Kind, name: string) {
  ensureValidDid(name)
  await using db = Database.sqlite('directory')
  const { rows } = await sql<{ sealed: Sealed }>`
    SELECT sealed FROM pdsflare_reservation WHERE kind = ${kind} AND name = ${name}
  `.execute(db.db)
  return rows.length ? unseal(name, 'reservation:' + kind, rows[0].sealed) : undefined
}

async function insertReservation(kind: Kind, name: string, bytes: Uint8Array) {
  ensureValidDid(name)
  const sealed = await seal(name, 'reservation:' + kind, bytes)
  await using db = Database.sqlite('directory')
  const { rows } = await sql`
    INSERT INTO pdsflare_reservation (kind, name, sealed)
    VALUES (${kind}, ${name}, ${sealed}) ON CONFLICT (kind, name) DO NOTHING RETURNING name
  `.execute(db.db)
  if (rows.length) return bytes
  const winner = await readReservation(kind, name)
  if (!winner) throw new Error('Reservation cleared during creation')
  return winner
}

export async function reserveKey(kind: Kind, did?: string) {
  if (did !== undefined) {
    const existing = await readReservation(kind, did)
    if (existing) return (await algorithm(kind).import(existing)).did()
  }
  const pair = await algorithm(kind).create({ exportable: true })
  const bytes = await insertReservation(kind, did ?? pair.did(), await pair.export())
  return (await algorithm(kind).import(bytes)).did()
}

export async function getReservedKey(kind: Kind, name: string) {
  const raw = await readReservation(kind, name)
  return raw ? algorithm(kind).import(raw, { exportable: true }) : undefined
}

export async function clearReservations(did: string, keys: { signingKey: string; kemKey: string }) {
  ensureValidDid(did)
  ensureValidDid(keys.signingKey)
  ensureValidDid(keys.kemKey)
  await using db = Database.sqlite('directory')
  await sql`
    DELETE FROM pdsflare_reservation
    WHERE name = ${did} OR (kind = 'signing' AND name = ${keys.signingKey})
      OR (kind = 'kem' AND name = ${keys.kemKey})
  `.execute(db.db)
}

export async function importReservation(kind: Kind, name: string, bytes: Uint8Array) {
  const pair = await algorithm(kind).import(bytes)
  if (name.startsWith('did:key:') && name !== pair.did()) {
    throw new Error('Reserved key does not match its name')
  }
  const result = await insertReservation(kind, name, bytes)
  if (!timingSafeEqual(result, bytes)) throw new Error('Refusing to overwrite a reserved key')
}

export async function* exportReservations(kind = '', name = ''): AsyncGenerator<Reservation> {
  await using db = Database.sqlite('directory')
  while (true) {
    const result = await sql<ReservationRow>`
      SELECT name, kind, sealed FROM pdsflare_reservation
      WHERE (kind, name) > (${kind}, ${name}) ORDER BY kind, name LIMIT 100
    `.execute(db.db)
    for (const row of result.rows) {
      kind = row.kind
      name = row.name
      yield {
        name,
        kind: row.kind,
        bytes: await unseal(name, 'reservation:' + row.kind, row.sealed),
      }
    }
    if (result.rows.length < 100) return
  }
}
