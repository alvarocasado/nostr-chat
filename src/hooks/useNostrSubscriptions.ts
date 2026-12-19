import { useEffect } from 'react'
import {
  subscribeEvents,
  publishEvent,
  parseProfile,
  buildChannelCreateEvent,
  buildChannelMessageEvent,
  buildGroupMessageEvent,
  buildProfileEvent,
  fetchEvents,
  GROUP_MESSAGE_KIND,
  LEGACY_GROUP_MESSAGE_KIND,
  type NostrProfile,
} from '../lib/nostr'
import { sendPrivate, buildPrivateSend, publishPrivateSend } from '../lib/privateSend'
import { expirationTags, serializeTimerNotice } from '../lib/expiry'
import { isRoomId, buildRoomSend } from '../lib/nip17Room'
import { encryptWithGroupKey } from '../lib/groupCrypto'
import { serializeReaction } from '../lib/reactions'
import { serializeCallStart } from '../lib/groupCall'
import { useNostrStore, type Channel } from '../store/nostrStore'
import {
  processChannelEvent,
  processDMEvent,
  processGiftWrap,
  processGroupEvent,
  extractRootChatId,
  extractGroupId,
} from '../lib/inbox'
import { GIFT_WRAP_KIND } from '../lib/giftWrap'
import { useStableArray } from './useStableArray'
import { useResyncTick } from './useResyncTick'
import { useReadRelays } from './useRelays'
import { usePeerRelays } from './usePeerRelays'
import { combineRelays } from '../lib/peerRelays'
import { getSigner } from '../lib/signer'
import { INITIAL_PAGE } from '../lib/pagination'

// Hook to load profiles for a list of pubkeys
export function useProfileLoader(pubkeys: string[]) {
  const { setProfile } = useNostrStore()
  const stablePubkeys = useStableArray(pubkeys)
  const stableRelays = useReadRelays()

  useEffect(() => {
    if (!stablePubkeys.length) return
    const missing = stablePubkeys.filter(pk => !useNostrStore.getState().profiles[pk])
    if (!missing.length) return

    const sub = subscribeEvents(
      stableRelays,
      { kinds: [0], authors: missing },
      (event) => {
        const profile = parseProfile(event)
        setProfile(event.pubkey, profile)
      }
    )
    return () => sub.close()
  }, [stablePubkeys, stableRelays, setProfile])
}

// Hook to subscribe to public channel messages
export function useChannelMessages(channelId: string | null) {
  const stableRelays = useReadRelays()

  useEffect(() => {
    if (!channelId) return

    let live = false
    const sub = subscribeEvents(
      stableRelays,
      { kinds: [42], '#e': [channelId], limit: INITIAL_PAGE },
      (event) => { void processChannelEvent(event, channelId, stableRelays, { live }) },
      () => { live = true },
    )
    return () => sub.close()
  }, [channelId, stableRelays])
}

// Hook to subscribe to DMs (two separate subscriptions: sent + received)
export function useDMMessages(myPubkey: string | null, theirPubkey: string | null) {
  const stableRelays = useReadRelays()
  const peer = usePeerRelays(theirPubkey)
  const receivedRelays = useStableArray(combineRelays(stableRelays, peer.write))
  // On restored sessions the signer is installed asynchronously after the
  // store rehydrates; setSignerCaps stores a fresh object, so depending on it
  // re-runs this effect once the signer exists (the getSigner guard below
  // otherwise kills the subscription for the whole session).
  const signerCaps = useNostrStore(s => s.signerCaps)

  useEffect(() => {
    if (!myPubkey || !theirPubkey) return
    if (!getSigner()) return

    // Messages I sent to them — my relays
    let live1 = false
    const sub1 = subscribeEvents(
      stableRelays,
      { kinds: [4], authors: [myPubkey], '#p': [theirPubkey], limit: INITIAL_PAGE },
      (event) => { void processDMEvent(event, myPubkey, stableRelays, { live: live1 }) },
      () => { live1 = true },
    )
    // Messages they sent to me — my read relays + their write relays (outbox)
    let live2 = false
    const sub2 = subscribeEvents(
      receivedRelays,
      { kinds: [4], authors: [theirPubkey], '#p': [myPubkey], limit: INITIAL_PAGE },
      (event) => { void processDMEvent(event, myPubkey, receivedRelays, { live: live2 }) },
      () => { live2 = true },
    )

    // Initial page of gift wraps (backfill only; the global inbox owns the
    // live 1059 subscription). Wraps are unfilterable by peer, so this fetches
    // my recent wraps and lets the router sort them.
    if (getSigner()?.caps.nip44) {
      void fetchEvents(receivedRelays, { kinds: [GIFT_WRAP_KIND], '#p': [myPubkey], limit: INITIAL_PAGE })
        .then(events => Promise.all(events.map(e => processGiftWrap(e, myPubkey, receivedRelays, { live: false }))))
        .catch(() => {})
    }

    return () => {
      sub1.close()
      sub2.close()
    }
  }, [myPubkey, theirPubkey, stableRelays, receivedRelays, signerCaps])
}

// Hook to discover public channels
export function useChannelDiscovery() {
  const { addChannel } = useNostrStore()
  const stableRelays = useReadRelays()

  useEffect(() => {
    const sub = subscribeEvents(
      stableRelays,
      { kinds: [40], limit: 50 },
      (event) => {
        try {
          const meta = JSON.parse(event.content)
          const channel: Channel = {
            id: event.id,
            name: meta.name || 'Unnamed Channel',
            about: meta.about,
            picture: meta.picture,
            creatorPubkey: event.pubkey,
            relayUrl: stableRelays[0],
          }
          addChannel(channel)
        } catch {
          // ignore malformed
        }
      }
    )
    return () => sub.close()
  }, [stableRelays, addChannel])
}

// Hook to subscribe to encrypted group messages
export function useGroupMessages(groupId: string | null) {
  const { groupKeys } = useNostrStore()
  const groupKey = groupId ? groupKeys[groupId] : null
  const stableRelays = useReadRelays()

  useEffect(() => {
    if (!groupId || !groupKey) return

    let live = false
    const sub = subscribeEvents(
      stableRelays,
      { kinds: [GROUP_MESSAGE_KIND, LEGACY_GROUP_MESSAGE_KIND], '#h': [groupId], limit: INITIAL_PAGE },
      (event) => { void processGroupEvent(event, groupId, useNostrStore.getState().allGroupKeys(groupId), stableRelays, { live }) },
      () => { live = true },
    )
    return () => sub.close()
  }, [groupId, groupKey, stableRelays])
}

// App-level inbox: keeps unread counts, sidebar previews, and notifications
// working for chats that are not currently open. Per-chat hooks above provide
// history backfill; the shared processors deduplicate side effects between them.
export function useGlobalInbox() {
  const { publicKey, joinedChannelIds, groups, signerCaps } = useNostrStore()
  const stableRelays = useReadRelays()
  const stableJoined = useStableArray(joinedChannelIds)
  // NIP-17 rooms arrive through the gift-wrap subscription, not by group id.
  const groupIds = useStableArray(groups.filter(g => !g.nip17).map(g => g.id))
  // Reopens every inbox subscription after the network returns or the app
  // wakes, so relays that dropped or never connected are retried and missed
  // events are backfilled (dedup keeps unread counts and notifications single).
  const resyncTick = useResyncTick()

  // All DMs addressed to me
  useEffect(() => {
    if (!publicKey) return
    if (!getSigner()) return

    let live = false
    const sub = subscribeEvents(
      stableRelays,
      { kinds: [4], '#p': [publicKey], limit: 100 },
      (event) => { void processDMEvent(event, publicKey, stableRelays, { live }) },
      () => { live = true },
    )
    return () => sub.close()
    // signerCaps: restored sessions install the signer after rehydration; the
    // fresh caps object re-runs this effect so the inbox subscribes at all.
  }, [publicKey, stableRelays, signerCaps, resyncTick])

  // Gift-wrapped DMs (NIP-17). Wraps cannot be filtered by author (ephemeral
  // signing keys), so this single global subscription serves every chat; the
  // router sorts by unwrapped sender. Only useful when we can nip44-decrypt.
  useEffect(() => {
    if (!publicKey) return
    if (!getSigner()?.caps.nip44) return

    let live = false
    const sub = subscribeEvents(
      stableRelays,
      { kinds: [GIFT_WRAP_KIND], '#p': [publicKey], limit: 100 },
      (event) => { void processGiftWrap(event, publicKey, stableRelays, { live }) },
      () => { live = true },
    )
    return () => sub.close()
  }, [publicKey, stableRelays, signerCaps, resyncTick])

  // All joined channels in one subscription
  useEffect(() => {
    if (!publicKey || stableJoined.length === 0) return
    const joined = new Set(stableJoined)

    let live = false
    const sub = subscribeEvents(
      stableRelays,
      { kinds: [42], '#e': stableJoined, limit: 50 },
      (event) => {
        const chatId = extractRootChatId(event.tags)
        if (chatId && joined.has(chatId)) void processChannelEvent(event, chatId, stableRelays, { live })
      },
      () => { live = true },
    )
    return () => sub.close()
  }, [publicKey, stableJoined, stableRelays, resyncTick])

  // All groups in one subscription; key looked up at event time so messages
  // flow as soon as a key arrives via invite or relay backup
  useEffect(() => {
    if (!publicKey || groupIds.length === 0) return
    const ids = new Set(groupIds)

    let live = false
    const sub = subscribeEvents(
      stableRelays,
      { kinds: [GROUP_MESSAGE_KIND, LEGACY_GROUP_MESSAGE_KIND], '#h': groupIds, limit: 50 },
      (event) => {
        const chatId = extractGroupId(event.tags)
        if (!chatId || !ids.has(chatId)) return
        const keys = useNostrStore.getState().allGroupKeys(chatId)
        if (keys.length > 0) void processGroupEvent(event, chatId, keys, stableRelays, { live })
      },
      () => { live = true },
    )
    return () => sub.close()
  }, [publicKey, groupIds, stableRelays, resyncTick])
}


// ─── Send / publish helpers ──────────────────────────────────────────────────

// Send a channel message; replyEventId adds NIP-10 reply tag
export async function sendChannelMessage(
  content: string,
  channelId: string,
  relays: string[],
  replyEventId?: string,
) {
  const event = await buildChannelMessageEvent(content, channelId, relays[0], replyEventId)
  await publishEvent(relays, event)
  return event
}

// Send a DM (gated: gift-wrapped when possible, legacy kind-4 otherwise).
// In a chat with a disappearing timer, edits, deletes and reactions expire too.
export async function sendDM(content: string, recipientPubkey: string) {
  const timer = useNostrStore.getState().disappearingTimers[recipientPubkey]
  return sendPrivate(content, recipientPubkey, expirationTags(timer))
}

// Change a 1:1 chat's or room's timer and tell the other side, whose app then
// uses the same timer. The notice shows in the thread as a system row.
export async function shareDisappearingTimer(chatId: string, seconds: number) {
  const state = useNostrStore.getState()
  if (!state.publicKey) return
  state.setDisappearingTimer(chatId, seconds)
  const content = serializeTimerNotice(seconds)
  // Key-based group: the notice goes out like any group message (no expiry, so it stays as a record).
  const keyGroup = state.groups.find(g => g.id === chatId && !isRoomId(g.id))
  if (keyGroup) {
    const key = state.groupKeys[chatId]
    if (!key) return
    const relays = state.writeRelays()
    const event = await sendGroupControl(content, chatId, key, relays, [])
    state.addMessage(chatId, { id: event.id, pubkey: state.publicKey, content, createdAt: event.created_at, tags: event.tags, kind: event.kind, status: 'sent' })
    return
  }
  const room = isRoomId(chatId) ? state.groups.find(g => g.id === chatId) : undefined
  if (isRoomId(chatId) && !room) return
  const ps = room ? await buildRoomSend(room.memberPubkeys, content) : await buildPrivateSend(chatId, content)
  state.addMessage(chatId, {
    id: ps.msgId,
    pubkey: state.publicKey,
    content,
    createdAt: ps.createdAt,
    tags: room ? [] : [['p', chatId]],
    kind: ps.kind,
    recipientPubkey: room ? undefined : chatId,
    decrypted: true,
    status: 'sent',
  })
  await publishPrivateSend(ps)
}

// ─── Reactions ───────────────────────────────────────────────────────────────
// Reactions ride the same transports as messages so DM/group reactions stay
// encrypted; the inbox processors route them out before they reach the message
// list. See lib/reactions.ts for the rationale.

export async function sendChannelReaction(
  target: string, emoji: string, op: 'add' | 'remove', channelId: string, relays: string[],
) {
  return sendChannelMessage(serializeReaction(target, emoji, op), channelId, relays)
}

export async function sendDMReaction(target: string, emoji: string, op: 'add' | 'remove', peer: string) {
  return sendDM(serializeReaction(target, emoji, op), peer)
}

// Send an already-serialized control message (reaction/edit/delete) to a group,
// encrypted with the group key so it rides the same transport as messages.
// In a group with a disappearing timer they expire too.
export async function sendGroupControl(
  content: string, groupId: string, groupKey: string, relays: string[],
  extraTags: string[][] = expirationTags(useNostrStore.getState().disappearingTimers[groupId]),
) {
  const encrypted = await encryptWithGroupKey(content, groupKey)
  const event = await buildGroupMessageEvent(encrypted, groupId, relays[0], undefined, extraTags)
  await publishEvent(relays, event)
  return event
}

export async function sendGroupReaction(
  target: string, emoji: string, op: 'add' | 'remove', groupId: string, groupKey: string, relays: string[],
) {
  return sendGroupControl(serializeReaction(target, emoji, op), groupId, groupKey, relays)
}

export async function sendGroupCallStart(callId: string, groupId: string, groupKey: string, relays: string[]) {
  return sendGroupControl(serializeCallStart(callId), groupId, groupKey, relays)
}

// Create a new channel
export async function createChannel(
  name: string,
  about: string,
  relays: string[],
) {
  const event = await buildChannelCreateEvent(name, about)
  await publishEvent(relays, event)
  return event
}

// Publish profile
export async function publishProfile(
  profile: Partial<NostrProfile>,
  relays: string[],
) {
  const event = await buildProfileEvent(profile)
  await publishEvent(relays, event)
  return event
}
