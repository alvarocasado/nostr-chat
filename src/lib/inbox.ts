import type { Event } from 'nostr-tools'
import { decryptDM, fetchEvent, parseProfile, buildGroupKeyBackupEvent, publishEvent } from './nostr'
import { decryptWithGroupKey, decryptWithGroupKeys } from './groupCrypto'
import { unwrapGiftWrap, GIFT_WRAP_KIND, RUMOR_KIND } from './giftWrap'
import { parseGroupRekeyPayload, parseGroupRemovePayload, parseMembersPayload, isHex64 } from './groupMembership'
import { useNostrStore, type Message, type Group } from '../store/nostrStore'
import { fireNotification } from './notifications'
import { getPeerRelays, combineRelays } from './peerRelays'
import {
  parseTransferPayload,
  handleFileStart,
  handleFileChunk,
  reconstructDataUrl,
  type FileTransferPayload,
  type IncomingTransfer,
} from './fileTransfer'
import { serializeMessage, getDisplayName, getPreviewText } from './fileUtils'
import { parseReactionPayload } from './reactions'
import { parseEditPayload, parseDeletePayload } from './messageOps'
import { parseCallStartPayload } from './groupCall'
import { parseCallLogPayload, callLogLabel } from './callLog'
import { isMentioned } from './mentions'
import { getUserDb } from './userDb'
import { isExpired, parseTimerNotice } from './expiry'
import { rumorParticipants, rumorSubject, roomIdFor, MAX_INCOMING_ROOM_SIZE } from './nip17Room'

// Plaintext content limit (channels + decrypted DMs): covers inline attachments
// up to the 150 KB INLINE_BASE64_THRESHOLD plus JSON wrapper overhead.
export const MAX_CONTENT_LEN = 200_000
// NIP-04 encrypts then base64-encodes, inflating size by ~33%.
// 200 KB plaintext → ~270 KB encrypted; use 300 KB to give headroom.
export const MAX_ENCRYPTED_CONTENT_LEN = 300_000

// ─── Side-effect dedup ───────────────────────────────────────────────────────
// The same event can be delivered by both the global inbox subscription and a
// per-chat subscription (and again as relay backfill after a restart). Adding
// the message is idempotent, but unread counts and notifications must run once.

const processedIds = new Set<string>()
const MAX_PROCESSED_IDS = 5000

/** Sync check-and-claim: returns true for the first caller per event id this session. */
function claimSideEffects(eventId: string): boolean {
  if (processedIds.has(eventId)) return false
  if (processedIds.size >= MAX_PROCESSED_IDS) {
    // Sets iterate in insertion order — drop the oldest half
    let toDrop = MAX_PROCESSED_IDS / 2
    for (const id of processedIds) {
      processedIds.delete(id)
      if (--toDrop <= 0) break
    }
  }
  processedIds.add(eventId)
  return true
}

/** Cross-session dedup: a message already in Dexie was counted when it first arrived. */
async function alreadyStored(eventId: string): Promise<boolean> {
  const db = getUserDb()
  if (!db) return false
  try {
    return (await db.messages.get(eventId)) !== undefined
  } catch {
    return false
  }
}

export function resetInboxDedup(): void {
  processedIds.clear()
  fetchingProfiles.clear()
}

// Backfilled (pre-EOSE) events only count as unread when newer than the last
// message the user saw in that chat — replays of old history stay quiet.
function shouldCountUnread(chatId: string, createdAt: number, live: boolean): boolean {
  if (live) return true
  return createdAt > (useNostrStore.getState().seenAt[chatId] ?? 0)
}

// ─── Profile loading ─────────────────────────────────────────────────────────

// Module-level set to deduplicate concurrent in-flight profile fetches
const fetchingProfiles = new Set<string>()

export function ensureProfile(pubkey: string, relays: string[]): void {
  const { profiles, setProfile } = useNostrStore.getState()
  if (profiles[pubkey] || fetchingProfiles.has(pubkey)) return
  fetchingProfiles.add(pubkey)
  getPeerRelays(pubkey, relays)
    .then(pr => fetchEvent(combineRelays(relays, pr.write), { kinds: [0], authors: [pubkey] }))
    .then(profileEvent => { if (profileEvent) setProfile(profileEvent.pubkey, parseProfile(profileEvent)) })
    .catch(() => {})
    .finally(() => fetchingProfiles.delete(pubkey))
}

// ─── File transfers ──────────────────────────────────────────────────────────

/** Called when the last chunk of an incoming transfer arrives. Reconstructs and stores the message. */
function finishTransfer(t: IncomingTransfer) {
  const { addMessage, publicKey } = useNostrStore.getState()
  // Sender already added the message optimistically in handleSendChunked
  if (t.senderPubkey === publicKey) return
  const dataUrl = reconstructDataUrl(t.mime, t.chunks, t.totalChunks)
  const content = serializeMessage('', { name: t.name, type: t.mime, size: t.size, data: dataUrl })
  addMessage(t.chatId, {
    // Keep the message id the bare transfer id (routeTransfer prefixes the
    // map key with chat and sender) so already-stored files don't duplicate.
    id: `transfer-${t.transferId.slice(t.transferId.lastIndexOf(':') + 1)}`,
    pubkey: t.senderPubkey,
    content,
    createdAt: t.createdAt,
    tags: [],
    kind: 4,
  })
}

/** Structural subset of Event used by handlers that only need id/pubkey/created_at. */
type SenderEvent = { id: string; pubkey: string; created_at: number }

/** Apply an incoming reaction control message to the store. Caller dedups by event id. */
function routeReaction(content: string, event: SenderEvent): boolean {
  const reaction = parseReactionPayload(content)
  if (!reaction) return false
  if (claimSideEffects(event.id)) {
    useNostrStore.getState().applyReaction(reaction.target, reaction.emoji, event.pubkey, reaction.op)
  }
  return true
}

/** Apply a creator-signed members update; never shown as a chat message. */
function routeMembers(content: string, groupId: string, event: Event): boolean {
  const payload = parseMembersPayload(content)
  if (!payload) return false
  if (claimSideEffects(event.id)) {
    const group = useNostrStore.getState().groups.find(g => g.id === groupId)
    if (group && event.pubkey === group.creatorPubkey) {
      useNostrStore.getState().setGroupMembers(groupId, payload.memberPubkeys, event.created_at)
    }
  }
  return true
}

/**
 * Apply an incoming edit/delete control message. `event.pubkey` is recorded as
 * the requester; the store only honours it at render time when it matches the
 * target message's own author, so nobody can edit or delete another's message.
 */
function routeMessageOp(content: string, event: SenderEvent): boolean {
  const edit = parseEditPayload(content)
  if (edit) {
    if (claimSideEffects(event.id)) {
      useNostrStore.getState().applyEdit(edit.target, event.pubkey, edit.content, event.created_at)
    }
    return true
  }
  const del = parseDeletePayload(content)
  if (del) {
    if (claimSideEffects(event.id)) {
      useNostrStore.getState().applyDelete(del.target, event.pubkey)
    }
    return true
  }
  return false
}

/** Route a group call-start announcement: stored as a call row, preview + notification. */
async function routeCallStart(content: string, groupId: string, event: Event, live: boolean): Promise<boolean> {
  const payload = parseCallStartPayload(content)
  if (!payload) return false
  const sideEffects = claimSideEffects(event.id) && !(await alreadyStored(event.id))
  useNostrStore.getState().addMessage(groupId, {
    id: event.id,
    pubkey: event.pubkey,
    content,
    createdAt: event.created_at,
    tags: event.tags,
    kind: event.kind,
  })
  if (sideEffects) {
    const { publicKey, groups, profiles, updateGroupLastMessage } = useNostrStore.getState()
    updateGroupLastMessage(groupId, 'Call started', event.created_at, false, {
      incrementUnread: shouldCountUnread(groupId, event.created_at, live),
    })
    if (live && event.pubkey !== publicKey) {
      const groupName = groups.find((g: Group) => g.id === groupId)?.name || 'Group'
      fireNotification(groupId, 'channel', groupName, `${getDisplayName(profiles[event.pubkey], event.pubkey)} started a call`)
    }
  }
  return true
}

function routeTransfer(transfer: FileTransferPayload, chatId: string, event: SenderEvent): void {
  // Key by chat + sender too: transfer ids are visible in public channels, so
  // keyed by id alone anyone could slip their own chunks into someone else's file.
  const key = `${chatId}:${event.pubkey}:${transfer.transferId}`
  if (transfer.type === 'file_start') {
    handleFileStart(key, transfer, chatId, event.pubkey, event.created_at)
  } else {
    const completed = handleFileChunk(key, transfer.index, transfer.data)
    if (completed) finishTransfer(completed)
  }
}

// ─── Helpers ─────────────────────────────────────────────────────────────────

/**
 * Handle a decrypted group_invite DM: join the group and back up the key once.
 * Idempotent — a group we already have is left untouched, so replays from
 * per-chat subscriptions or relay backfill do not re-add or re-publish.
 */
async function handleGroupInvite(event: { pubkey: string; created_at: number }, decrypted: string, relays: string[]): Promise<void> {
  try {
    const payload = JSON.parse(decrypted) as { groupId?: string; groupKeyHex?: string; groupName?: string; memberPubkeys?: unknown }
    const { groupId, groupKeyHex, groupName } = payload
    if (!groupId || !groupKeyHex || !groupName) return

    const { groups, publicKey, addGroup, setGroupKey } = useNostrStore.getState()
    if (!publicKey) return

    const validatedMembers = Array.isArray(payload.memberPubkeys) &&
      payload.memberPubkeys.every(isHex64) &&
      payload.memberPubkeys.includes(publicKey)
      ? payload.memberPubkeys
      : [publicKey]

    const existing = groups.find(g => g.id === groupId)
    if (existing) {
      // Re-invite (e.g. after removal): only the creator can rotate/re-grant
      // membership, and only with a genuinely new epoch that isn't stale.
      if (event.pubkey !== existing.creatorPubkey) return
      const state = useNostrStore.getState()
      if (state.allGroupKeys(groupId).includes(groupKeyHex)) return
      if (event.created_at <= (state.groupKeyRotatedAt[groupId] ?? 0)) return

      state.rotateGroupKey(groupId, groupKeyHex, event.created_at)
      state.setGroupMembers(groupId, validatedMembers, event.created_at)
      state.clearGroupRemoved(groupId)

      try {
        const keysOldestFirst = useNostrStore.getState().allGroupKeys(groupId).slice().reverse()
        const backup = await buildGroupKeyBackupEvent(groupId, keysOldestFirst)
        publishEvent(useNostrStore.getState().writeRelays(), backup).catch(() => {})
      } catch { /* backup is best-effort */ }
      return
    }

    addGroup({
      id: groupId,
      name: groupName,
      creatorPubkey: event.pubkey,
      memberPubkeys: validatedMembers,
      relayUrl: relays[0],
      lastMessage: 'Joined via invite',
      lastMessageAt: event.created_at,
    })
    setGroupKey(groupId, groupKeyHex)

    // Publish own key backup so cross-device recovery works
    const backup = await buildGroupKeyBackupEvent(groupId, [groupKeyHex])
    publishEvent(useNostrStore.getState().writeRelays(), backup).catch(() => {})
  } catch {
    // not a valid group invite or build/publish failed — ignore
  }
}

/**
 * Handle a group_rekey DM: only honoured from the group's creator, and only
 * when newer than the last accepted rotation (stale replays are dropped).
 */
async function handleGroupRekey(event: { pubkey: string; created_at: number }, decrypted: string): Promise<void> {
  const payload = parseGroupRekeyPayload(decrypted)
  if (!payload) return
  const state = useNostrStore.getState()
  const group = state.groups.find(g => g.id === payload.groupId)
  if (!group || event.pubkey !== group.creatorPubkey) return
  if (event.created_at <= (state.groupKeyRotatedAt[payload.groupId] ?? 0)) return

  state.rotateGroupKey(payload.groupId, payload.groupKeyHex, event.created_at)
  state.setGroupMembers(payload.groupId, payload.memberPubkeys, event.created_at)

  // Refresh the cross-device backup with the full epoch list (oldest→newest)
  try {
    const keysOldestFirst = useNostrStore.getState().allGroupKeys(payload.groupId).slice().reverse()
    const backup = await buildGroupKeyBackupEvent(payload.groupId, keysOldestFirst)
    publishEvent(useNostrStore.getState().writeRelays(), backup).catch(() => {})
  } catch { /* backup is best-effort */ }
}

/** Tag on a held invite's message carrying the original invite JSON. */
export const HELD_INVITE_TAG = 'held-group-invite'

/**
 * A new-group invite from someone who isn't an accepted contact is not joined.
 * It becomes a readable message in their request, carrying the invite in a
 * tag, so Accept can join it later. Returns null when it should be handled now.
 */
function holdStrangerInvite(p: PrivatePayload): PrivatePayload | null {
  const { contacts, groups } = useNostrStore.getState()
  if (contacts.some(c => c.pubkey === p.senderPubkey && !c.pending)) return null
  try {
    const { groupId, groupName } = JSON.parse(p.plaintext) as { groupId?: unknown; groupName?: unknown }
    if (typeof groupId !== 'string' || typeof groupName !== 'string') return null
    if (groups.some(g => g.id === groupId)) return null  // re-invites keep the creator-only path
    return {
      ...p,
      plaintext: `Invited you to the group "${groupName.slice(0, 80)}". Accept to join.`,
      tags: [...p.tags.filter(t => t[0] !== HELD_INVITE_TAG), [HELD_INVITE_TAG, p.plaintext]],
    }
  } catch {
    return null
  }
}

/** After the user accepts a message request, join the group invites held from that sender. */
export async function joinHeldGroupInvites(pubkey: string): Promise<void> {
  const { messages, relays } = useNostrStore.getState()
  for (const m of messages[pubkey] ?? []) {
    if (m.pubkey !== pubkey) continue
    const invite = m.tags.find(t => t[0] === HELD_INVITE_TAG)?.[1]
    if (invite) await handleGroupInvite({ pubkey: m.pubkey, created_at: m.createdAt }, invite, relays)
  }
}

/** Handle a group_remove DM: courtesy notice that I was removed. Creator-only. */
function handleGroupRemove(event: { pubkey: string; created_at: number }, decrypted: string): void {
  const payload = parseGroupRemovePayload(decrypted)
  if (!payload) return
  const { groups, markGroupRemoved } = useNostrStore.getState()
  const group = groups.find(g => g.id === payload.groupId)
  if (!group || group.removed || event.pubkey !== group.creatorPubkey) return
  markGroupRemoved(payload.groupId)
}

/** Resolve the chat (channel/group) an event belongs to from its NIP-10 e tags. */
export function extractRootChatId(tags: string[][]): string | null {
  const root = tags.find(t => t[0] === 'e' && t[3] === 'root')
  if (root?.[1]) return root[1]
  return tags.find(t => t[0] === 'e')?.[1] ?? null
}

/**
 * Resolve the private group an event belongs to from its h tag. Group ids
 * are UUIDs, not event ids, so they ride h tags — strict relays reject
 * non-hex values in e tags ("unexpected size for fixed-size tag").
 */
export function extractGroupId(tags: string[][]): string | null {
  return tags.find(t => t[0] === 'h')?.[1] ?? null
}

export interface ProcessOpts {
  /** True when the event arrived after EOSE (a live message, not relay backfill). */
  live: boolean
}

// ─── Event processors ────────────────────────────────────────────────────────
// Shared by the global inbox and per-chat subscriptions; safe to call multiple
// times with the same event.

export async function processChannelEvent(
  event: Event,
  channelId: string,
  relays: string[],
  opts: ProcessOpts,
): Promise<void> {
  if (event.content.length > MAX_CONTENT_LEN) return

  // Route file-transfer control messages; don't add them to the message list
  const transfer = parseTransferPayload(event.content)
  if (transfer) {
    if (claimSideEffects(event.id)) routeTransfer(transfer, channelId, event)
    return
  }

  // Route reaction / edit / delete control messages; not shown as messages
  if (routeReaction(event.content, event)) return
  if (routeMessageOp(event.content, event)) return

  const sideEffects = claimSideEffects(event.id) && !(await alreadyStored(event.id))

  const msg: Message = {
    id: event.id,
    pubkey: event.pubkey,
    content: event.content,
    createdAt: event.created_at,
    tags: event.tags,
    kind: event.kind,
    channelId,
  }
  useNostrStore.getState().addMessage(channelId, msg)
  if (!sideEffects) return

  const { publicKey, channels, profiles, updateChannelLastMessage } = useNostrStore.getState()
  const isMention = !!publicKey && isMentioned(publicKey, event.content, event.tags)
  updateChannelLastMessage(channelId, getPreviewText(event.content), event.created_at, isMention, {
    incrementUnread: shouldCountUnread(channelId, event.created_at, opts.live),
  })

  if (opts.live && event.pubkey !== publicKey) {
    const channelName = channels.find(c => c.id === channelId)?.name || 'Channel'
    const senderName = getDisplayName(profiles[event.pubkey], event.pubkey)
    const preview = getPreviewText(event.content)
    fireNotification(channelId, isMention ? 'mention' : 'channel', `#${channelName}`, `${senderName}: ${preview}`)
  }

  ensureProfile(event.pubkey, relays)
}

/**
 * A peer's (or our other device's) disappearing-timer change: adopt it so both
 * sides use one timer, and keep it as a system row. Not a chat message, so no
 * unread count or notification. Strangers can't set your timers.
 */
function routeTimerNotice(chatId: string, m: { id: string; senderPubkey: string; content: string; createdAt: number; tags: string[][]; kind: number }, myPubkey: string, recipientPubkey?: string): boolean {
  const seconds = parseTimerNotice(m.content)
  if (seconds === null) return false
  const state = useNostrStore.getState()
  const allowed = m.senderPubkey === myPubkey || (recipientPubkey
    ? state.contacts.some(c => c.pubkey === chatId && !c.pending)
    : state.groups.some(g => g.id === chatId && g.memberPubkeys.includes(m.senderPubkey)))
  if (!allowed) return true
  state.setDisappearingTimer(chatId, seconds, m.createdAt)
  state.addMessage(chatId, {
    id: m.id, pubkey: m.senderPubkey, content: m.content, createdAt: m.createdAt,
    tags: m.tags, kind: m.kind, recipientPubkey, decrypted: true,
  })
  return true
}

interface PrivatePayload {
  id: string           // event id (legacy) or rumor id (wrapped)
  senderPubkey: string
  peer: string         // the chat this belongs to
  plaintext: string
  createdAt: number
  tags: string[][]
  kind: number          // 4 or 14
}

/**
 * Shared post-decrypt routing for legacy NIP-04 DMs and unwrapped NIP-17
 * rumors: file-transfer/group-control/reaction/edit/delete dispatch, request
 * gating, pending-contact insertion, call-log preview rules, notifications,
 * and profile loading. Callers are responsible for decrypting/unwrapping and
 * resolving the chat peer before calling this.
 */
async function routePrivatePayload(p: PrivatePayload, myPubkey: string, relays: string[], opts: ProcessOpts): Promise<void> {
  const srcEvent: SenderEvent = { id: p.id, pubkey: p.senderPubkey, created_at: p.createdAt }
  const incoming = p.senderPubkey !== myPubkey

  // Blocked senders get nothing through: not files, invites, reactions or edits.
  if (incoming && useNostrStore.getState().blockedPubkeys.includes(p.senderPubkey)) return

  // Route file-transfer control messages
  const transfer = parseTransferPayload(p.plaintext)
  if (transfer) {
    if (claimSideEffects(p.id)) routeTransfer(transfer, p.peer, srcEvent)
    return
  }

  // Group membership control DMs are not chat messages. Handle and stop.
  if (p.plaintext.startsWith('{')) {
    try {
      const controlType = (JSON.parse(p.plaintext) as { type?: string })?.type
      if (controlType === 'group_invite') {
        const held = incoming ? holdStrangerInvite(p) : null
        if (!held) {
          await handleGroupInvite(srcEvent, p.plaintext, relays)
          return
        }
        p = held  // shown as a message request below; joined only on Accept
      }
      if (controlType === 'group_rekey') {
        await handleGroupRekey(srcEvent, p.plaintext)
        return
      }
      if (controlType === 'group_remove') {
        handleGroupRemove(srcEvent, p.plaintext)
        return
      }
    } catch { /* not JSON — regular message */ }
  }

  // Route reaction / edit / delete control messages; not shown as messages
  if (routeReaction(p.plaintext, srcEvent)) return
  if (routeMessageOp(p.plaintext, srcEvent)) return
  if (routeTimerNotice(p.peer, { id: p.id, senderPubkey: p.senderPubkey, content: p.plaintext, createdAt: p.createdAt, tags: p.tags, kind: p.kind }, myPubkey, p.peer)) return

  // 1:1 call history record: stored as a message (rendered as a call row),
  // but with its own preview text and quieter badge/notification rules.
  const callLog = parseCallLogPayload(p.plaintext)

  // Request gate (incoming only)
  if (incoming) {
    const { dismissedRequests } = useNostrStore.getState()
    const dismissedAt = dismissedRequests[p.peer]
    if (dismissedAt !== undefined && p.createdAt <= dismissedAt) return
  }

  const sideEffects = claimSideEffects(p.id) && !(await alreadyStored(p.id))

  // Unknown sender (no contact yet) becomes a pending request; insert the
  // contact directly so it is NOT published to the public kind-3 follow list.
  const existingContact = useNostrStore.getState().contacts.find(c => c.pubkey === p.peer)
  const isPending = incoming && (!existingContact || existingContact.pending === true)
  if (incoming && !existingContact) {
    useNostrStore.setState(state =>
      state.contacts.some(c => c.pubkey === p.peer)
        ? state
        : { contacts: [{ pubkey: p.peer, pending: true }, ...state.contacts] }
    )
  }

  const msg: Message = {
    id: p.id,
    pubkey: p.senderPubkey,
    content: p.plaintext,
    createdAt: p.createdAt,
    tags: p.tags,
    kind: p.kind,
    recipientPubkey: p.peer,
    decrypted: true,
  }
  useNostrStore.getState().addMessage(p.peer, msg)
  if (!sideEffects || p.senderPubkey === myPubkey) return

  const { profiles, updateContactLastMessage } = useNostrStore.getState()
  const preview = callLog ? callLogLabel(callLog, false) : getPreviewText(p.plaintext)
  // Completed/declined call rows are records of a call you took part in —
  // nothing is unread. Only missed/busy behave like an unread message.
  const isMissedCall = callLog !== null && (callLog.outcome === 'missed' || callLog.outcome === 'busy')
  const countsAsUnread = callLog === null || isMissedCall
  updateContactLastMessage(p.peer, preview, p.createdAt, {
    incrementUnread: countsAsUnread && shouldCountUnread(p.peer, p.createdAt, opts.live),
  })

  if (opts.live && !isPending && (callLog === null || isMissedCall)) {
    const senderName = getDisplayName(profiles[p.senderPubkey], p.senderPubkey)
    fireNotification(p.peer, 'dm', senderName, preview, profiles[p.senderPubkey]?.picture)
  }

  ensureProfile(p.senderPubkey, relays)
}

export async function processDMEvent(
  event: Event,
  myPubkey: string,
  relays: string[],
  opts: ProcessOpts,
): Promise<void> {
  if (event.content.length > MAX_ENCRYPTED_CONTENT_LEN) return
  if (isExpired(event.tags)) return // disappearing message whose time has passed

  const peer = event.pubkey === myPubkey
    ? event.tags.find(t => t[0] === 'p')?.[1]
    : event.pubkey
  if (!peer) return

  let decrypted: string
  try {
    decrypted = await decryptDM(peer, event.content)
  } catch {
    return // decryption failed — skip
  }
  if (decrypted.length > MAX_CONTENT_LEN) return

  await routePrivatePayload(
    { id: event.id, senderPubkey: event.pubkey, peer, plaintext: decrypted, createdAt: event.created_at, tags: event.tags, kind: event.kind },
    myPubkey, relays, opts,
  )
}

/** Unwrap a kind-1059 gift wrap and route its rumor through the shared private
 * pipeline. Dedup keys on the RUMOR id, so the self copy and the recipient
 * copy of the same message collapse. */
export async function processGiftWrap(event: Event, myPubkey: string, relays: string[], opts: ProcessOpts): Promise<void> {
  if (event.kind !== GIFT_WRAP_KIND) return
  const un = await unwrapGiftWrap(event)
  if (!un || isExpired(un.tags)) return // disappearing message whose time has passed
  // More than one other person on the rumor: a NIP-17 room, not a 1:1 DM.
  const participants = rumorParticipants(un.senderPubkey, un.tags)
  if (participants.filter(pk => pk !== myPubkey).length > 1) {
    await routeRoomMessage(un, participants, myPubkey, relays, opts)
    return
  }
  // Sent copies come back addressed to me with me as sender; the chat peer is
  // then the rumor's p tag. Received messages: peer = sender.
  const peer = un.senderPubkey === myPubkey
    ? un.tags.find(t => t[0] === 'p')?.[1]
    : un.senderPubkey
  if (!peer) return
  await routePrivatePayload(
    { id: un.rumorId, senderPubkey: un.senderPubkey, peer, plaintext: un.content, createdAt: un.createdAt, tags: un.tags, kind: RUMOR_KIND },
    myPubkey, relays, opts,
  )
}

export async function processGroupEvent(
  event: Event,
  groupId: string,
  groupKeys: string[],
  relays: string[],
  opts: ProcessOpts,
): Promise<void> {
  if (isExpired(event.tags)) return // disappearing message whose time has passed
  let plaintext: string
  let retiredKey = false
  try {
    plaintext = await decryptWithGroupKey(event.content, groupKeys[0])
  } catch {
    try {
      plaintext = await decryptWithGroupKeys(event.content, groupKeys.slice(1))
      retiredKey = true
    } catch {
      return // decryption failed — skip
    }
  }
  if (plaintext.length > MAX_CONTENT_LEN) return
  // A removed member still holds the keys from before their removal. Old
  // history under a retired key stays readable, but a non-member posting
  // under one after the rotation is someone who was removed.
  if (retiredKey) {
    const state = useNostrStore.getState()
    const group = state.groups.find(g => g.id === groupId)
    const rotatedAt = state.groupKeyRotatedAt[groupId] ?? 0
    if (group && event.created_at > rotatedAt && !group.memberPubkeys.includes(event.pubkey)) return
  }

  // Route reaction / edit / delete control messages; not shown as messages
  if (routeReaction(plaintext, event)) return
  if (routeMessageOp(plaintext, event)) return
  if (routeMembers(plaintext, groupId, event)) return
  if (routeTimerNotice(groupId, { id: event.id, senderPubkey: event.pubkey, content: plaintext, createdAt: event.created_at, tags: event.tags, kind: event.kind }, useNostrStore.getState().publicKey ?? '')) return
  if (await routeCallStart(plaintext, groupId, event, opts.live)) return

  const sideEffects = claimSideEffects(event.id) && !(await alreadyStored(event.id))

  const msg: Message = {
    id: event.id,
    pubkey: event.pubkey,
    content: plaintext,
    createdAt: event.created_at,
    tags: event.tags,
    kind: event.kind,
  }
  useNostrStore.getState().addMessage(groupId, msg)
  if (!sideEffects) return

  const { publicKey, groups, profiles, updateGroupLastMessage } = useNostrStore.getState()
  const isMention = !!publicKey && isMentioned(publicKey, plaintext, event.tags)
  updateGroupLastMessage(groupId, getPreviewText(plaintext), event.created_at, isMention, {
    incrementUnread: shouldCountUnread(groupId, event.created_at, opts.live),
  })

  if (opts.live && event.pubkey !== publicKey) {
    const groupName = groups.find((g: Group) => g.id === groupId)?.name || 'Group'
    fireNotification(groupId, 'channel', groupName, `${getDisplayName(profiles[event.pubkey], event.pubkey)}: ${getPreviewText(plaintext)}`)
  }

  ensureProfile(event.pubkey, relays)
}

/**
 * Route an unwrapped rumor addressed to a NIP-17 room. A room we don't have
 * yet is created only when we wrote to it (self copy from another device) or
 * an accepted contact did; anything else is dropped as likely spam, because
 * gift wraps carry no sender reputation.
 */
async function routeRoomMessage(
  un: { senderPubkey: string; content: string; createdAt: number; rumorId: string; tags: string[][] },
  participants: string[],
  myPubkey: string,
  relays: string[],
  opts: ProcessOpts,
): Promise<void> {
  if (!participants.includes(myPubkey) || participants.length > MAX_INCOMING_ROOM_SIZE) return
  const roomId = await roomIdFor(participants)
  const srcEvent: SenderEvent = { id: un.rumorId, pubkey: un.senderPubkey, created_at: un.createdAt }
  const state = useNostrStore.getState()
  if (state.blockedPubkeys.includes(un.senderPubkey)) return

  if (routeReaction(un.content, srcEvent)) return
  if (routeMessageOp(un.content, srcEvent)) return
  const existing = state.groups.find(g => g.id === roomId)
  if (!existing) {
    const fromContact = state.contacts.some(c => c.pubkey === un.senderPubkey && !c.pending)
    if (un.senderPubkey !== myPubkey && !fromContact) return
    const others = participants.filter(pk => pk !== myPubkey)
    state.addGroup({
      id: roomId,
      name: others.map(pk => getDisplayName(state.profiles[pk], pk)).join(', '),
      creatorPubkey: un.senderPubkey,
      memberPubkeys: participants,
      relayUrl: '',
      nip17: true,
    })
  }

  if (routeTimerNotice(roomId, { id: un.rumorId, senderPubkey: un.senderPubkey, content: un.content, createdAt: un.createdAt, tags: un.tags, kind: RUMOR_KIND }, myPubkey)) return

  // Newest subject names the room (any member may change it).
  const subject = rumorSubject(un.tags)
  if (subject) {
    useNostrStore.setState(s => ({
      groups: s.groups.map(g => g.id === roomId && (g.subjectAt ?? 0) <= un.createdAt
        ? { ...g, name: subject, subjectAt: un.createdAt, subjectPending: undefined }
        : g),
    }))
  }

  const sideEffects = claimSideEffects(un.rumorId) && !(await alreadyStored(un.rumorId))
  useNostrStore.getState().addMessage(roomId, {
    id: un.rumorId,
    pubkey: un.senderPubkey,
    content: un.content,
    createdAt: un.createdAt,
    tags: un.tags,
    kind: RUMOR_KIND,
    decrypted: true,
  })
  if (!sideEffects || un.senderPubkey === myPubkey) return

  const { groups, profiles, updateGroupLastMessage } = useNostrStore.getState()
  const preview = getPreviewText(un.content)
  updateGroupLastMessage(roomId, preview, un.createdAt, isMentioned(myPubkey, un.content, un.tags), {
    incrementUnread: shouldCountUnread(roomId, un.createdAt, opts.live),
  })
  if (opts.live) {
    const roomName = groups.find(g => g.id === roomId)?.name || 'Group'
    fireNotification(roomId, 'channel', roomName, `${getDisplayName(profiles[un.senderPubkey], un.senderPubkey)}: ${preview}`)
  }
  ensureProfile(un.senderPubkey, relays)
}
