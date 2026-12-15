// Kind 10050 (NIP-17): both the "I read gift wraps" capability signal and the
// DM-delivery relay list. A peer's 10050 exists only if their client reads
// kind 1059, so gating sends on it makes the rollout self-coordinating.
// ponytail: session memory cache only (24h TTL) — no Dexie table; a cold app
// re-fetches one small replaceable event per peer per day.
import type { Event } from 'nostr-tools'
import { fetchEvent, publishEvent } from './nostr'
import { requireSigner, getSigner } from './signer'
import { getPeerRelays, combineRelays } from './peerRelays'

export const DM_RELAY_LIST_KIND = 10050
const TTL_MS = 24 * 60 * 60 * 1000
// A miss sends the next message as legacy kind 4 (sender and recipient public),
// so it must not stick: look again after a few minutes.
const NEGATIVE_TTL_MS = 10 * 60 * 1000
const MAX_DM_RELAYS = 4
// NIP-17 asks for small DM relay lists (1 to 3): every extra relay is one
// more place that stores your wraps and sees when they arrive.
const OWN_DM_RELAYS = 3

/** Our own DM relays: where our 10050 points and our self-copies go. */
export function ownDmRelays(readRelays: string[]): string[] {
  return readRelays.slice(0, OWN_DM_RELAYS)
}

export interface DmCaps {
  nip17: boolean
  relays: string[]
}

const cache = new Map<string, { caps: DmCaps; fetchedAt: number }>()

export function resetDmCapsCache(): void {
  cache.clear()
}

export function parseDmRelayList(event: Event): string[] {
  return event.tags
    .filter(t => t[0] === 'relay' && typeof t[1] === 'string' && /^wss?:\/\//.test(t[1]))
    .map(t => t[1])
    .slice(0, MAX_DM_RELAYS)
}

export async function buildDmRelayListEvent(relays: string[]): Promise<Event> {
  return requireSigner().signEvent({
    kind: DM_RELAY_LIST_KIND,
    created_at: Math.floor(Date.now() / 1000),
    tags: relays.map(url => ['relay', url]),
    content: '',
  })
}

export async function fetchDmCaps(pubkey: string, discoveryRelays: string[]): Promise<DmCaps> {
  const hit = cache.get(pubkey)
  if (hit && Date.now() - hit.fetchedAt < (hit.caps.nip17 ? TTL_MS : NEGATIVE_TTL_MS)) return hit.caps

  try {
    // Also ask the peer's own write relays: that is where their 10050 lives
    // when they share none of our relays.
    const peerWrite = (await getPeerRelays(pubkey, discoveryRelays).catch(() => ({ write: [] as string[] }))).write
    const event = await fetchEvent(combineRelays(discoveryRelays, peerWrite), { kinds: [DM_RELAY_LIST_KIND], authors: [pubkey], limit: 1 })
    const caps: DmCaps = event ? { nip17: true, relays: parseDmRelayList(event) } : { nip17: false, relays: [] }
    cache.set(pubkey, { caps, fetchedAt: Date.now() })
    return caps
  } catch {
    return { nip17: false, relays: [] } // lookup failed: not cached, retried next send
  }
}

/** Publish our own 10050 once if none exists. Only when the signer can nip44. */
export async function ensureOwnDmRelayList(relays: string[]): Promise<void> {
  const signer = getSigner()
  if (!signer || !signer.caps.nip44) return
  try {
    const existing = await fetchEvent(relays, { kinds: [DM_RELAY_LIST_KIND], authors: [signer.pubkey], limit: 1 })
    const wanted = ownDmRelays(relays)
    if (existing) {
      const current = parseDmRelayList(existing)
      if (current.length === wanted.length && wanted.every(u => current.includes(u))) return
    }
    await publishEvent(relays, await buildDmRelayListEvent(wanted))
  } catch { /* best-effort; retried next login */ }
}
