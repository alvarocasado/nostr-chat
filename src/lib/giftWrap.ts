// NIP-17/NIP-59 gift wrap, hand-rolled from the two Signer primitives
// (signEvent + nip44Encrypt/Decrypt) so one code path serves LocalSigner and
// NIP-07 — nostr-tools' nip17 helpers require a raw private key, which NIP-07
// never exposes. Rumor (kind 14, UNSIGNED, real created_at) → seal (kind 13,
// signed by sender, nip44 to target) → wrap (kind 1059, signed by a throwaway
// ephemeral key, nip44 to target, created_at randomized into the past).
import {
  finalizeEvent, generateSecretKey, getEventHash, verifyEvent,
  nip44, type Event, type UnsignedEvent,
} from 'nostr-tools'
import { requireSigner, getSigner } from './signer'
import { expirationOf, fuzzWrapExpiry } from './expiry'

export const GIFT_WRAP_KIND = 1059
export const SEAL_KIND = 13
export const RUMOR_KIND = 14

// Mirror inbox limits; kept local to avoid an import cycle with inbox.ts.
const MAX_ENCRYPTED_LEN = 300_000
const MAX_PLAINTEXT_LEN = 200_000

const TWO_DAYS_S = 2 * 24 * 60 * 60

function randomPastTimestamp(): number {
  return Math.floor(Date.now() / 1000) - Math.floor(Math.random() * TWO_DAYS_S)
}

export interface GiftWrapResult {
  rumorId: string
  createdAt: number
  wrapForRecipient: Event
  wrapForSelf: Event
}

export interface UnwrappedDM {
  senderPubkey: string
  content: string
  createdAt: number
  rumorId: string
  tags: string[][]
}

export async function buildGiftWraps(recipientPubkey: string, content: string, extraTags: string[][] = []): Promise<GiftWrapResult> {
  const { rumorId, createdAt, wraps, wrapForSelf } = await buildRumorWraps([recipientPubkey], content, extraTags)
  return { rumorId, createdAt, wrapForRecipient: wraps[0].event, wrapForSelf }
}

export interface RumorWraps {
  rumorId: string
  createdAt: number
  /** One wrap per recipient, in the order given. */
  wraps: { target: string; event: Event }[]
  wrapForSelf: Event
}

/** One kind-14 rumor p-tagging every recipient (a NIP-17 room when more than
 *  one), sealed and wrapped separately to each recipient and to ourselves. */
export async function buildRumorWraps(recipients: string[], content: string, extraTags: string[][] = []): Promise<RumorWraps> {
  const signer = requireSigner()
  const createdAt = Math.floor(Date.now() / 1000)
  const rumor: UnsignedEvent = {
    kind: RUMOR_KIND,
    created_at: createdAt,
    tags: [...recipients.map(pk => ['p', pk]), ...extraTags],
    content,
    pubkey: signer.pubkey,
  }
  const rumorId = getEventHash(rumor)
  const rumorJson = JSON.stringify({ ...rumor, id: rumorId })
  // NIP-17: an expiring message also puts a time on the wrap, so relays that
  // support NIP-40 drop it. Each wrap gets its own fuzzed time (see
  // fuzzWrapExpiry); the exact one stays in the rumor. Seals keep no tags.
  const rumorExp = expirationOf(extraTags)

  const wrapFor = (target: string) => sealAndWrap(target, rumorJson, GIFT_WRAP_KIND, randomPastTimestamp(),
    rumorExp === undefined ? [] : [['expiration', String(fuzzWrapExpiry(rumorExp))]])

  const wraps: { target: string; event: Event }[] = []
  for (const target of recipients) wraps.push({ target, event: await wrapFor(target) })
  return { rumorId, createdAt, wraps, wrapForSelf: await wrapFor(signer.pubkey) }
}

/** Seal a rumor (signed by us, nip44 to target) and wrap it with a
 *  throwaway key, so relays see only the recipient, never the sender. */
async function sealAndWrap(target: string, rumorJson: string, wrapKind: number, wrapCreatedAt: number, wrapTags: string[][] = []): Promise<Event> {
  const signer = requireSigner()
  const seal = await signer.signEvent({
    kind: SEAL_KIND,
    created_at: randomPastTimestamp(),
    tags: [],
    content: await signer.nip44Encrypt(target, rumorJson),
  })
  const ephemeralSk = generateSecretKey()
  const wrap = finalizeEvent({
    kind: wrapKind,
    created_at: wrapCreatedAt,
    tags: [['p', target], ...wrapTags],
    content: nip44.encrypt(JSON.stringify(seal), nip44.getConversationKey(ephemeralSk, target)),
  }, ephemeralSk)
  ephemeralSk.fill(0)
  return wrap
}

/** Decrypt a wrap and its seal; the rumor's author is checked against the
 *  seal's signer (NIP-17 anti-spoof). Throws on anything malformed. */
async function openWrap(event: Event): Promise<UnsignedEvent> {
  const signer = requireSigner()
  if (event.content.length > MAX_ENCRYPTED_LEN) throw new Error('too large')
  const seal = JSON.parse(await signer.nip44Decrypt(event.pubkey, event.content)) as Event
  if (seal.kind !== SEAL_KIND || typeof seal.pubkey !== 'string') throw new Error('not a seal')
  if (typeof seal.content !== 'string' || seal.content.length > MAX_ENCRYPTED_LEN) throw new Error('bad seal')
  if (!verifyEvent(seal)) throw new Error('bad seal signature')
  const rumor = JSON.parse(await signer.nip44Decrypt(seal.pubkey, seal.content)) as UnsignedEvent
  if (rumor.pubkey !== seal.pubkey) throw new Error('spoofed rumor')
  if (typeof rumor.content !== 'string' || rumor.content.length > MAX_PLAINTEXT_LEN) throw new Error('bad rumor')
  if (typeof rumor.created_at !== 'number') throw new Error('bad rumor')
  return rumor
}

export async function unwrapGiftWrap(event: Event): Promise<UnwrappedDM | null> {
  const signer = getSigner()
  if (!signer || !signer.caps.nip44) return null
  if (event.kind !== GIFT_WRAP_KIND) return null
  try {
    const rumor = await openWrap(event)
    if (rumor.kind !== RUMOR_KIND) return null
    // Recompute the id from the ORIGINAL rumor fields — never trust an embedded
    // id, and never hash the sanitized tags below (that would change the id
    // for legitimate messages with odd tags and break cross-copy dedup).
    const rumorId = getEventHash({ kind: rumor.kind, created_at: rumor.created_at, tags: rumor.tags as string[][], content: rumor.content, pubkey: rumor.pubkey })
    const tags = Array.isArray(rumor.tags)
      ? rumor.tags.filter((t): t is string[] => Array.isArray(t) && t.every(x => typeof x === 'string'))
      : []
    return { senderPubkey: rumor.pubkey, content: rumor.content, createdAt: rumor.created_at, rumorId, tags }
  } catch {
    return null // undecryptable / malformed — not addressed to us or garbage
  }
}

// Live signals (call signals 24100, typing 24101, read receipts 24102) ride
// an ephemeral gift wrap (kind 21059: relays pass it on and never store it).
// Signed with our own key and p-tagged, they showed relays who calls or
// reads whom, and when. Wrapped, relays see only the recipient.
export const EPHEMERAL_WRAP_KIND = 21059
const WRAPPABLE_SIGNAL_KINDS = [24100, 24101, 24102]
/** Turn off to send live signals signed in the clear again (rollback switch). */
export const WRAP_SIGNALS = true

/** Sign a live signal as before, or wrap it when we can (nip44 signer). */
export async function signOrWrapSignal(target: string, t: { kind: number; tags: string[][]; content: string }): Promise<Event> {
  const signer = requireSigner()
  const template = { ...t, created_at: Math.floor(Date.now() / 1000) }
  if (!WRAP_SIGNALS || !signer.caps.nip44) return signer.signEvent(template)
  const rumor: UnsignedEvent = { ...template, pubkey: signer.pubkey }
  const rumorJson = JSON.stringify({ ...rumor, id: getEventHash(rumor) })
  return sealAndWrap(target, rumorJson, EPHEMERAL_WRAP_KIND, template.created_at)
}

/**
 * The signal inside an ephemeral wrap, as an event from its real author (the
 * seal's signer); a plain signal comes back as is. Null for anything that
 * doesn't open or isn't a live signal.
 */
export async function openSignal(event: Event): Promise<Event | null> {
  if (event.kind !== EPHEMERAL_WRAP_KIND) return event
  const signer = getSigner()
  if (!signer?.caps.nip44) return null
  try {
    const rumor = await openWrap(event)
    if (!WRAPPABLE_SIGNAL_KINDS.includes(rumor.kind)) return null
    const tags = Array.isArray(rumor.tags) ? rumor.tags : []
    return { ...rumor, tags, id: getEventHash({ ...rumor, tags }), sig: '' }
  } catch {
    return null
  }
}
