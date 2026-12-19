import type { Event } from 'nostr-tools'
import { signOrWrapSignal } from './giftWrap'
import { getSetting } from './userDb'
import { requireSigner } from './signer'

export const CALL_SIGNAL_KIND = 24100

// Kind 24100 is ephemeral, but some relays store and replay it on subscribe,
// ringing the callee for calls that ended minutes ago. Calls are real-time:
// any signal older than this is a replay, not a live call.
export const MAX_CALL_SIGNAL_AGE_SEC = 60

export function isStaleCallSignal(createdAtSec: number, nowMs = Date.now()): boolean {
  return createdAtSec < Math.floor(nowMs / 1000) - MAX_CALL_SIGNAL_AGE_SEC
}

export const ICE_SERVERS: RTCIceServer[] = [
  { urls: 'stun:stun.l.google.com:19302' },
  { urls: 'stun:stun1.l.google.com:19302' },
]

const BASE_ICE: RTCIceServer[] = [
  { urls: 'stun:stun.l.google.com:19302' },
  { urls: 'stun:stun.cloudflare.com:3478' },
]

/** Returns base STUN servers plus any saved TURN config from the user's DB. */
export async function getIceServers(): Promise<RTCIceServer[]> {
  try {
    const raw = await getSetting<string>('turn_config', '')
    if (!raw) return BASE_ICE
    const extra = JSON.parse(raw) as RTCIceServer[]
    if (Array.isArray(extra) && extra.length > 0) return [...BASE_ICE, ...extra]
  } catch { /* corrupt data */ }
  return BASE_ICE
}

export type MediaType = 'audio' | 'video'
export type CallSignalType = 'call-offer' | 'call-answer' | 'ice-candidate' | 'call-end'

export interface CallSignal {
  type: CallSignalType
  callId: string
  groupId?: string          // present on group-call signals; absent on 1:1
  mediaType?: MediaType
  sdp?: string
  candidate?: RTCIceCandidateInit
  reason?: 'rejected' | 'busy' | 'ended'
  iceServers?: RTCIceServer[]
}

// NIP-44 call signals, rolled out in two steps: the Nov 27 release taught
// every client to read both NIP-04 and NIP-44 signals; this sends NIP-44.
// NIP-04 has no authentication and is malleable, so it stays only as the
// fallback for a signer that can't do NIP-44.
export const SEND_NIP44_CALL_SIGNALS = true

/** NIP-04 ciphertext is `base64?iv=base64`; NIP-44 is a single base64 payload. */
export function isNip04Ciphertext(content: string): boolean {
  return content.includes('?iv=')
}

export async function buildCallSignalEvent(
  recipientPubkey: string,
  signal: CallSignal,
  useNip44 = SEND_NIP44_CALL_SIGNALS,
): Promise<Event> {
  const signer = requireSigner()
  const plain = JSON.stringify(signal)
  const encrypted = useNip44 && signer.caps.nip44
    ? await signer.nip44Encrypt(recipientPubkey, plain)
    : await signer.nip04Encrypt(recipientPubkey, plain)
  return signOrWrapSignal(recipientPubkey, { kind: CALL_SIGNAL_KIND, tags: [['p', recipientPubkey]], content: encrypted })
}

const VALID_SIGNAL_TYPES: CallSignalType[] = ['call-offer', 'call-answer', 'ice-candidate', 'call-end']
const MAX_SDP_LEN = 65_536
const MAX_CALL_ID_LEN = 128
const MAX_ICE_SERVERS = 20

function isValidCallSignal(obj: unknown): obj is CallSignal {
  if (!obj || typeof obj !== 'object') return false
  const s = obj as Record<string, unknown>

  if (!VALID_SIGNAL_TYPES.includes(s.type as CallSignalType)) return false
  if (typeof s.callId !== 'string' || s.callId.length === 0 || s.callId.length > MAX_CALL_ID_LEN) return false

  if (s.groupId !== undefined) {
    if (typeof s.groupId !== 'string' || s.groupId.length === 0 || s.groupId.length > MAX_CALL_ID_LEN) return false
  }

  if (s.sdp !== undefined) {
    if (typeof s.sdp !== 'string' || s.sdp.length > MAX_SDP_LEN) return false
  }
  if (s.mediaType !== undefined && s.mediaType !== 'audio' && s.mediaType !== 'video') return false
  if (s.candidate !== undefined && (typeof s.candidate !== 'object' || s.candidate === null)) return false

  if (s.iceServers !== undefined) {
    if (!Array.isArray(s.iceServers) || s.iceServers.length > MAX_ICE_SERVERS) return false
    for (const srv of s.iceServers as unknown[]) {
      if (!srv || typeof srv !== 'object') return false
      const { urls } = srv as Record<string, unknown>
      if (typeof urls !== 'string' && !Array.isArray(urls)) return false
    }
  }

  return true
}

/**
 * Fetches fresh ICE servers for use at call-initiation time.
 * For Metered.ca mode this calls the API to get new time-scoped credentials
 * rather than reusing the cached ones, so they can be safely shared in the
 * encrypted call-offer signal.
 * Falls back to the cached config (getIceServers) on any error.
 */
export async function fetchCallIceServers(): Promise<RTCIceServer[]> {
  try {
    const mode = await getSetting<string>('turn_mode', '')
    if (mode !== 'metered') return getIceServers()

    const metered = await getSetting<{ subdomain: string; apiKey: string } | null>('turn_metered_config', null)
    if (!metered?.subdomain || !metered?.apiKey) return getIceServers()
    const cleanSubdomain = metered.subdomain.replace(/\.metered\.live$/i, '')

    const res = await fetch(
      `https://${encodeURIComponent(cleanSubdomain)}.metered.live/api/v1/turn/credentials?apiKey=${encodeURIComponent(metered.apiKey)}`
    )
    if (!res.ok) return getIceServers()
    const servers = await res.json() as RTCIceServer[]
    if (!Array.isArray(servers) || servers.length === 0) return getIceServers()

    return [...BASE_ICE, ...servers]
  } catch {
    return getIceServers()
  }
}

/** Merges two ICE server lists, appending remote servers after local ones. */
export function mergeIceServers(local: RTCIceServer[], remote: RTCIceServer[]): RTCIceServer[] {
  return remote.length === 0 ? local : [...local, ...remote]
}

export async function decryptCallSignal(
  senderPubkey: string,
  content: string,
): Promise<CallSignal | null> {
  try {
    const signer = requireSigner()
    const plain = isNip04Ciphertext(content)
      ? await signer.nip04Decrypt(senderPubkey, content)
      : await signer.nip44Decrypt(senderPubkey, content)
    const obj = JSON.parse(plain) as unknown
    return isValidCallSignal(obj) ? obj : null
  } catch {
    return null
  }
}

export function isGroupSignal(s: CallSignal): boolean {
  return s.groupId !== undefined
}

export type ActiveCallType = 'none' | 'dm' | 'group'

/** A 1:1 offer gets a busy reply when a 1:1 call is active or a group call holds the media. */
export function shouldReplyBusy(isIdle: boolean, activeCallType: ActiveCallType): boolean {
  return !isIdle || activeCallType === 'group'
}

/** getUserMedia honoring the user's saved device preferences (same logic as the 1:1 call path). */
export async function getCallUserMedia(type: MediaType): Promise<MediaStream> {
  const [audioSetting, videoSetting] = await Promise.all([
    getSetting<string>('media_audio_device', ''),
    getSetting<string>('media_video_device', ''),
  ])
  const audioId = audioSetting || undefined
  const videoId = videoSetting || undefined
  return navigator.mediaDevices.getUserMedia({
    audio: audioId ? { deviceId: { ideal: audioId } } : true,
    video: type === 'video'
      ? { width: 1280, height: 720, ...(videoId ? { deviceId: { ideal: videoId } } : { facingMode: 'user' as const }) }
      : false,
  })
}
