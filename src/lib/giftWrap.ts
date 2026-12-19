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

  const wrapFor = async (target: string): Promise<Event> => {
    const seal = await signer.signEvent({
      kind: SEAL_KIND,
      created_at: randomPastTimestamp(),
      tags: [],
      content: await signer.nip44Encrypt(target, rumorJson),
    })
    const ephemeralSk = generateSecretKey()
    const wrap = finalizeEvent({
      kind: GIFT_WRAP_KIND,
      created_at: randomPastTimestamp(),
      tags: [['p', target], ...(rumorExp === undefined ? [] : [['expiration', String(fuzzWrapExpiry(rumorExp))]])],
      content: nip44.encrypt(JSON.stringify(seal), nip44.getConversationKey(ephemeralSk, target)),
    }, ephemeralSk)
    ephemeralSk.fill(0)
    return wrap
  }

  const wraps: { target: string; event: Event }[] = []
  for (const target of recipients) wraps.push({ target, event: await wrapFor(target) })
  return { rumorId, createdAt, wraps, wrapForSelf: await wrapFor(signer.pubkey) }
}

export async function unwrapGiftWrap(event: Event): Promise<UnwrappedDM | null> {
  const signer = getSigner()
  if (!signer || !signer.caps.nip44) return null
  if (event.kind !== GIFT_WRAP_KIND) return null
  if (event.content.length > MAX_ENCRYPTED_LEN) return null
  try {
    const seal = JSON.parse(await signer.nip44Decrypt(event.pubkey, event.content)) as Event
    if (seal.kind !== SEAL_KIND || typeof seal.pubkey !== 'string') return null
    if (typeof seal.content !== 'string' || seal.content.length > MAX_ENCRYPTED_LEN) return null
    if (!verifyEvent(seal)) return null
    const rumor = JSON.parse(await signer.nip44Decrypt(seal.pubkey, seal.content)) as UnsignedEvent
    if (rumor.kind !== RUMOR_KIND) return null
    if (rumor.pubkey !== seal.pubkey) return null // NIP-17 anti-spoof
    if (typeof rumor.content !== 'string' || rumor.content.length > MAX_PLAINTEXT_LEN) return null
    if (typeof rumor.created_at !== 'number') return null
    // Recompute the id from the ORIGINAL rumor fields — never trust an embedded
    // id, and never hash the sanitized tags below (that would change the id
    // for legitimate messages with odd tags and break cross-copy dedup).
    const rumorId = getEventHash({ kind: rumor.kind, created_at: rumor.created_at, tags: rumor.tags as string[][], content: rumor.content, pubkey: rumor.pubkey })
    const tags = Array.isArray(rumor.tags)
      ? rumor.tags.filter((t): t is string[] => Array.isArray(t) && t.every(x => typeof x === 'string'))
      : []
    return { senderPubkey: seal.pubkey, content: rumor.content, createdAt: rumor.created_at, rumorId, tags }
  } catch {
    return null // undecryptable / malformed — not addressed to us or garbage
  }
}
