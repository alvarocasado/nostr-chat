import {
  generateSecretKey,
  getPublicKey,
  nip19,
  SimplePool,
  type Event,
  type EventTemplate,
  type Filter,
  type VerifiedEvent,
} from 'nostr-tools'
import { encryptWithGroupKey } from './groupCrypto'
import { mentionTags } from './mentions'
import { requireSigner, getSigner, encryptPreferNip44 } from './signer'
import { signOrWrapSignal } from './giftWrap'

// Group messages: regular-range kind so relays store full history.
// The previous kind (10042) sits in NIP-01's replaceable range (10000-19999),
// where relays keep only the latest event per pubkey — collapsing group
// history to one message per member. Still read for back-compat.
export const GROUP_MESSAGE_KIND = 1042
export const LEGACY_GROUP_MESSAGE_KIND = 10042

// Typing indicators: ephemeral range, in the app's 241xx block next to the
// call-signal kind (24100). The previous kind (24133) collides with NIP-46.
export const TYPING_INDICATOR_KIND = 24101

export const DEFAULT_RELAYS = [
  'wss://relay.damus.io',
  'wss://relay.nostr.band',
  'wss://nos.lol',
  'wss://relay.snort.social',
  'wss://nostr.wine',
  'wss://relay.primal.net',
]

// Key management
export function generateKeys() {
  const sk = generateSecretKey()
  const pk = getPublicKey(sk)
  return { sk, pk }
}

export function encodeNsec(sk: Uint8Array): string {
  return nip19.nsecEncode(sk)
}

export function encodePubkey(pk: string): string {
  return nip19.npubEncode(pk)
}

// Build kind-0 (profile) event
export async function buildProfileEvent(profile: {
  name?: string
  display_name?: string
  about?: string
  picture?: string
  nip05?: string
}): Promise<Event> {
  return requireSigner().signEvent({
    kind: 0,
    created_at: Math.floor(Date.now() / 1000),
    tags: [],
    content: JSON.stringify(profile),
  })
}

// Build kind-4 (encrypted DM) - NIP-04
export async function buildDMEvent(recipientPubkey: string, content: string, extraTags: string[][] = []): Promise<Event> {
  const signer = requireSigner()
  const encryptedContent = await signer.nip04Encrypt(recipientPubkey, content)
  return signer.signEvent({
    kind: 4,
    created_at: Math.floor(Date.now() / 1000),
    tags: [['p', recipientPubkey], ...extraTags],
    content: encryptedContent,
  })
}

// Decrypt kind-4 DM
export async function decryptDM(senderPubkey: string, encryptedContent: string): Promise<string> {
  return requireSigner().nip04Decrypt(senderPubkey, encryptedContent)
}

// Build kind-40 (channel creation)
export async function buildChannelCreateEvent(name: string, about: string): Promise<Event> {
  return requireSigner().signEvent({
    kind: 40,
    created_at: Math.floor(Date.now() / 1000),
    tags: [],
    content: JSON.stringify({ name, about }),
  })
}

// Build ephemeral typing indicator (not stored by relays)
export async function buildTypingEvent(chatType: 'dm' | 'channel', chatId: string): Promise<Event> {
  // A DM's typing signal is wrapped like call signals; a public channel's isn't.
  if (chatType === 'dm') return signOrWrapSignal(chatId, { kind: TYPING_INDICATOR_KIND, tags: [['p', chatId]], content: 'typing' })
  const tags = [['e', chatId]]
  return requireSigner().signEvent({
    kind: TYPING_INDICATOR_KIND,
    created_at: Math.floor(Date.now() / 1000),
    tags,
    content: 'typing',
  })
}

// Build kind-42 (channel message); replyEventId adds NIP-10 reply tag
export async function buildChannelMessageEvent(
  content: string,
  channelId: string,
  relayUrl: string,
  replyEventId?: string,
): Promise<Event> {
  const tags: string[][] = [['e', channelId, relayUrl, 'root']]
  if (replyEventId) tags.push(['e', replyEventId, '', 'reply'])
  tags.push(...mentionTags(content))  // NIP-27: p tags for npub/nprofile mentions
  return requireSigner().signEvent({ kind: 42, created_at: Math.floor(Date.now() / 1000), tags, content })
}

// Pool singleton
let pool: SimplePool | null = null

export function getPool(): SimplePool {
  if (!pool) {
    // Without these, a relay socket that drops (network change, phone sleep,
    // relay restart) closes every subscription on it for good, so live DMs
    // stop arriving until a reload. Reconnect resubscribes with backoff;
    // ping detects half-open sockets after a device wakes.
    pool = new SimplePool({ enableReconnect: true, enablePing: true })
  }
  return pool
}

// Fetch single event
export async function fetchEvent(relays: string[], filter: Filter): Promise<Event | null> {
  const p = getPool()
  return p.get(relays, filter)
}

// NIP-42: a relay that follows NIP-17 serves gift wraps (kind 1059) only to
// the user they are addressed to, after a sign-in. Answer that only when
// reading wraps, never on publish: signing in to the recipient's relay while
// sending would tell it who the sender is, which the gift wrap hides.
const GIFT_WRAP_READ_KINDS = [1059, 21059] // stored and ephemeral gift wraps

function authFor(filter: Filter): ((t: EventTemplate) => Promise<VerifiedEvent>) | undefined {
  if (!filter.kinds?.some(k => GIFT_WRAP_READ_KINDS.includes(k))) return undefined
  const signer = getSigner()
  if (!signer) return undefined
  return t => signer.signEvent(t) as Promise<VerifiedEvent>
}

// Subscribe to events with a single filter
export function subscribeEvents(
  relays: string[],
  filter: Filter,
  onEvent: (event: Event) => void,
  onEose?: () => void,
) {
  const p = getPool()
  return p.subscribeMany(relays, filter, {
    onevent: onEvent,
    oneose: onEose,
    onauth: authFor(filter),
  })
}

// Publish event to relays
export async function publishEvent(relays: string[], event: Event): Promise<void> {
  const p = getPool()
  await Promise.any(p.publish(relays, event))
}

// Fetch multiple events matching a filter (collects until EOSE)
export async function fetchEvents(relays: string[], filter: Filter): Promise<Event[]> {
  const p = getPool()
  const events: Event[] = []
  await new Promise<void>(resolve => {
    const sub = p.subscribeMany(relays, filter, {
      onevent: (e) => events.push(e),
      oneose: () => { sub.close(); resolve() },
      onauth: authFor(filter),
    })
  })
  return events
}

// Build group message event (content is pre-encrypted by caller)
export async function buildGroupMessageEvent(
  encryptedContent: string,
  groupId: string,
  relayUrl: string,
  replyEventId?: string,
  extraTags: string[][] = [], // an expiration tag in a group with a disappearing timer
): Promise<Event> {
  // Group ids are UUIDs, not event ids: strict relays reject them in e tags,
  // so groups are addressed NIP-29-style via h. Replies still e-tag the
  // real target event id.
  const tags: string[][] = [['h', groupId, relayUrl]]
  if (replyEventId) tags.push(['e', replyEventId, '', 'reply'])
  tags.push(...extraTags)
  return requireSigner().signEvent({ kind: GROUP_MESSAGE_KIND, created_at: Math.floor(Date.now() / 1000), tags, content: encryptedContent })
}

// Build kind-30040 group metadata event (content encrypted with group key)
export async function buildGroupMetadataEvent(
  groupKeyHex: string,
  groupId: string,
  name: string,
  about: string,
  memberPubkeys: string[],
): Promise<Event> {
  const encrypted = await encryptWithGroupKey(JSON.stringify({ name, about, memberPubkeys }), groupKeyHex)
  return requireSigner().signEvent({ kind: 30040, created_at: Math.floor(Date.now() / 1000), tags: [['d', groupId]], content: encrypted })
}

// Build kind-30041 self-encrypted key backup (NIP-44 to own pubkey; NIP-04 only
// for a signer without NIP-44).
// Content is JSON {keys:[oldest→newest]}; readers also accept the legacy bare hex.
export async function buildGroupKeyBackupEvent(groupId: string, keysOldestFirst: string[]): Promise<Event> {
  const signer = requireSigner()
  const encrypted = await encryptPreferNip44(signer, signer.pubkey, JSON.stringify({ keys: keysOldestFirst }))
  return signer.signEvent({ kind: 30041, created_at: Math.floor(Date.now() / 1000), tags: [['d', groupId]], content: encrypted })
}

// Shorten pubkey for display
export function shortPubkey(pk: string): string {
  return pk.slice(0, 8) + '...' + pk.slice(-4)
}

// Parse profile from kind-0 event content
export interface NostrProfile {
  name?: string
  display_name?: string
  about?: string
  picture?: string
  nip05?: string
  website?: string
  pubkey: string
}

export function parseProfile(event: Event): NostrProfile {
  try {
    const data = JSON.parse(event.content) as Partial<NostrProfile>
    return { ...data, pubkey: event.pubkey }
  } catch {
    return { pubkey: event.pubkey }
  }
}
