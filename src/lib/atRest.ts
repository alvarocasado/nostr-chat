import { getUserDb } from './userDb'
import type { MessageRecord } from './db'

// In passphrase mode, chat history and the persisted state blob (contacts,
// group keys, profiles) are sealed with AES-GCM under a key derived from the
// nsec, which is only in memory after unlock. Indexes (chat id, timestamps)
// stay readable so history queries keep working.

const PREFIX = '\u0000enc1:'
const STORE_BLOB = 'nostr-chat-storage'

let key: CryptoKey | null = null
let locked = false

function b64(bytes: Uint8Array): string {
  let s = ''
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000))
  return btoa(s)
}
const unb64 = (s: string) => Uint8Array.from(atob(s), c => c.charCodeAt(0))

/** Passphrase mode before unlock: nothing may be read or written. */
export function lockAtRest(): void { key = null; locked = true }
export function isAtRestLocked(): boolean { return locked }
export function clearAtRest(): void { key = null; locked = false }

/** Derive the data key from the nsec; new writes are sealed until resealAll(false). */
export async function openAtRest(sk: Uint8Array): Promise<void> {
  const base = await crypto.subtle.importKey('raw', sk, 'HKDF', false, ['deriveKey'])
  key = await crypto.subtle.deriveKey(
    { name: 'HKDF', hash: 'SHA-256', salt: new Uint8Array(32), info: new TextEncoder().encode('nostr-chat at-rest v1') },
    base, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt'],
  )
  locked = false
}

export async function seal(s: string): Promise<string> {
  if (!key) return s
  const iv = crypto.getRandomValues(new Uint8Array(12))
  const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, new TextEncoder().encode(s))
  return `${PREFIX}${b64(iv)}:${b64(new Uint8Array(ct))}`
}

/** Plaintext as is; sealed text decrypted, or null without the key. */
export async function unseal(s: string): Promise<string | null> {
  if (!s.startsWith(PREFIX)) return s
  if (!key) return null
  const [iv, ct] = s.slice(PREFIX.length).split(':')
  try {
    return new TextDecoder().decode(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: unb64(iv) }, key, unb64(ct)))
  } catch {
    return null
  }
}

export async function sealRecord(r: MessageRecord): Promise<MessageRecord> {
  if (!key) return r
  const { content, tags, replyTo, ...rest } = r
  return { ...rest, content: await seal(JSON.stringify({ content, tags, replyTo })), tags: [] }
}

export async function unsealRecord(r: MessageRecord): Promise<MessageRecord | null> {
  if (!r.content.startsWith(PREFIX)) return r
  const plain = await unseal(r.content)
  if (plain === null) return null
  const { content, tags, replyTo } = JSON.parse(plain) as Pick<MessageRecord, 'content' | 'tags' | 'replyTo'>
  return { ...r, content, tags, replyTo }
}

/**
 * Rewrite stored history and the state blob sealed (needs openAtRest first)
 * or back to plaintext, which also turns sealing off.
 */
export async function resealAll(sealed: boolean): Promise<void> {
  const db = getUserDb()
  if (db) {
    const stale = (v: string) => v.startsWith(PREFIX) !== sealed
    const blob = await db.settings.get(STORE_BLOB)
    if (blob && stale(blob.value)) {
      const plain = await unseal(blob.value)
      if (plain !== null) await db.settings.put({ key: STORE_BLOB, value: sealed ? await seal(plain) : plain })
    }
    const out: MessageRecord[] = []
    for (const r of await db.messages.toArray()) {
      if (!stale(r.content)) continue
      const open = await unsealRecord(r)
      if (open) out.push(sealed ? await sealRecord(open) : open)
    }
    if (out.length) await db.messages.bulkPut(out)
  }
  if (!sealed) key = null
}
