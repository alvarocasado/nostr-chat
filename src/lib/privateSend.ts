// Single choke point for all private sends (chat DMs, DM reactions/edits/
// deletes, call logs, group invite/rekey/remove). Gift wrap iff our signer
// can nip44 AND the peer advertises kind 10050 or already uses NIP-17 in this
// chat; otherwise legacy kind 4 targeted exactly as before.
import type { Event } from 'nostr-tools'
import { buildDMEvent, publishEvent } from './nostr'
import { buildGiftWraps, RUMOR_KIND } from './giftWrap'
import { fetchDmCaps, ownDmRelays } from './dmCaps'
import { getPeerRelays, combineRelays } from './peerRelays'
import { requireSigner } from './signer'
import { useNostrStore } from '../store/nostrStore'

export interface Publishable {
  event: Event
  relays: string[]
}

export interface PrivateSend {
  msgId: string
  createdAt: number
  kind: number
  publishables: Publishable[]
}

/** The chat already holds NIP-17 messages, so the peer reads gift wraps even
 *  if their 10050 can't be found right now. Never downgrade such a chat. */
function chatUsesNip17(peerPubkey: string): boolean {
  return (useNostrStore.getState().messages[peerPubkey] ?? []).some(m => m.kind === RUMOR_KIND)
}

/** Where our own copy of a wrap goes: our DM relays (our write relays if we
 *  have no read relays at all). */
export function selfWrapRelays(): string[] {
  const state = useNostrStore.getState()
  const dm = ownDmRelays(state.readRelays())
  return dm.length > 0 ? dm : state.writeRelays()
}

/** Where a wrap for `peer` goes: their 10050 relays, else their read relays. */
export async function wrapTargets(peer: string, dmRelays: string[], discovery: string[]): Promise<string[]> {
  if (dmRelays.length > 0) return dmRelays
  return combineRelays([], (await getPeerRelays(peer, discovery)).read)
}

/** extraTags go on the message itself (an expiration tag for disappearing messages). */
export async function buildPrivateSend(peerPubkey: string, content: string, extraTags: string[][] = []): Promise<PrivateSend> {
  const signer = requireSigner()
  const state = useNostrStore.getState()
  const myWrite = state.writeRelays()

  if (signer.caps.nip44) {
    const caps = await fetchDmCaps(peerPubkey, state.readRelays())
    if (caps.nip17 || chatUsesNip17(peerPubkey)) {
      const { rumorId, createdAt, wrapForRecipient, wrapForSelf } = await buildGiftWraps(peerPubkey, content, extraTags)
      // NIP-17: a wrap goes only to the recipient's DM relays (their read
      // relays if they list none), and our copy only to our own DM relays.
      // Spreading wraps over our general write relays put them on relays
      // the recipient never reads, for anyone to collect.
      return {
        msgId: rumorId,
        createdAt,
        kind: RUMOR_KIND,
        publishables: [
          { event: wrapForRecipient, relays: await wrapTargets(peerPubkey, caps.relays, state.readRelays()) },
          { event: wrapForSelf, relays: selfWrapRelays() },
        ],
      }
    }
  }

  const event = await buildDMEvent(peerPubkey, content, extraTags)
  const peerRead = (await getPeerRelays(peerPubkey, state.readRelays())).read
  return {
    msgId: event.id,
    createdAt: event.created_at,
    kind: 4,
    publishables: [{ event, relays: combineRelays(myWrite, peerRead) }],
  }
}

export async function publishPrivateSend(ps: PrivateSend): Promise<void> {
  await Promise.all(ps.publishables.map(p => publishEvent(p.relays, p.event)))
}

export async function sendPrivate(content: string, recipientPubkey: string, extraTags: string[][] = []): Promise<PrivateSend> {
  const ps = await buildPrivateSend(recipientPubkey, content, extraTags)
  await publishPrivateSend(ps)
  return ps
}
