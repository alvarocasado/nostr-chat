import { vi, describe, it, expect, beforeEach, afterEach } from 'vitest'

// Signals stay plain here; wrapping is covered in signalWrap.test.ts.
vi.mock('../lib/giftWrap', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../lib/giftWrap')>()
  const { requireSigner } = await import('../lib/signer')
  return {
    ...actual,
    signOrWrapSignal: (_to: string, t: { kind: number; tags: string[][]; content: string }) =>
      requireSigner().signEvent({ ...t, created_at: Math.floor(Date.now() / 1000) }),
  }
})
import { generateKeys } from '../lib/nostr'
import { installTestSigner } from '../test/signer'
import { clearSigner, getSigner } from '../lib/signer'
import {
  buildCallSignalEvent,
  decryptCallSignal,
  isGroupSignal,
  shouldReplyBusy,
  ICE_SERVERS,
  CALL_SIGNAL_KIND,
  isStaleCallSignal,
  MAX_CALL_SIGNAL_AGE_SEC,
  type CallSignal,
} from '../lib/webrtc'

// ─── Helpers ────────────────────────────────────────────────────────────────

function makeKeypair() {
  const { sk, pk } = generateKeys()
  return { sk, pk }
}

const OFFER_SIGNAL: CallSignal = {
  type: 'call-offer',
  callId: 'test-call-1',
  mediaType: 'audio',
  sdp: 'v=0\r\no=- 123 456 IN IP4 0.0.0.0\r\ns=-\r\n',
}

const ANSWER_SIGNAL: CallSignal = {
  type: 'call-answer',
  callId: 'test-call-1',
  sdp: 'v=0\r\no=- 789 123 IN IP4 0.0.0.0\r\ns=-\r\n',
}

const ICE_SIGNAL: CallSignal = {
  type: 'ice-candidate',
  callId: 'test-call-1',
  candidate: { candidate: 'candidate:1 1 UDP 2122252543 10.0.0.1 54321 typ host', sdpMid: '0', sdpMLineIndex: 0 },
}

const END_SIGNAL: CallSignal = {
  type: 'call-end',
  callId: 'test-call-1',
  reason: 'ended',
}

// ─── buildCallSignalEvent ────────────────────────────────────────────────────

describe('buildCallSignalEvent', () => {
  let senderSk: Uint8Array
  let senderPk: string

  beforeEach(() => {
    const kp = makeKeypair()
    senderSk = kp.sk
    senderPk = kp.pk
    installTestSigner(senderSk)
  })

  afterEach(() => {
    clearSigner()
  })

  it('produces an event with kind 24100', async () => {
    const recipient = makeKeypair()
    const event = await buildCallSignalEvent(recipient.pk, OFFER_SIGNAL)
    expect(event.kind).toBe(CALL_SIGNAL_KIND)
    expect(event.kind).toBe(24100)
  })

  it('tags the recipient pubkey with a p-tag', async () => {
    const recipient = makeKeypair()
    const event = await buildCallSignalEvent(recipient.pk, OFFER_SIGNAL)
    const pTag = event.tags.find(t => t[0] === 'p')
    expect(pTag).toBeDefined()
    expect(pTag![1]).toBe(recipient.pk)
  })

  it('does not leak plaintext signal in event content', async () => {
    const recipient = makeKeypair()
    const event = await buildCallSignalEvent(recipient.pk, OFFER_SIGNAL)
    expect(event.content).not.toContain('call-offer')
    expect(event.content).not.toContain(OFFER_SIGNAL.sdp)
  })

  it('sets a recent created_at timestamp', async () => {
    const recipient = makeKeypair()
    const before = Math.floor(Date.now() / 1000)
    const event = await buildCallSignalEvent(recipient.pk, OFFER_SIGNAL)
    const after = Math.floor(Date.now() / 1000)
    expect(event.created_at).toBeGreaterThanOrEqual(before)
    expect(event.created_at).toBeLessThanOrEqual(after)
  })

  it('produces a valid event signature', async () => {
    const recipient = makeKeypair()
    const event = await buildCallSignalEvent(recipient.pk, OFFER_SIGNAL)
    expect(event.sig).toMatch(/^[0-9a-f]{128}$/)
    expect(event.pubkey).toBe(senderPk)
  })
})

// ─── decryptCallSignal ───────────────────────────────────────────────────────

describe('decryptCallSignal', () => {
  afterEach(() => {
    clearSigner()
  })

  it('round-trips a call-offer signal', async () => {
    const sender = makeKeypair()
    const recipient = makeKeypair()
    installTestSigner(sender.sk)
    const event = await buildCallSignalEvent(recipient.pk, OFFER_SIGNAL)
    clearSigner()
    installTestSigner(recipient.sk)
    const result = await decryptCallSignal(sender.pk, event.content)
    expect(result).toEqual(OFFER_SIGNAL)
  })

  it('round-trips a call-answer signal', async () => {
    const sender = makeKeypair()
    const recipient = makeKeypair()
    installTestSigner(sender.sk)
    const event = await buildCallSignalEvent(recipient.pk, ANSWER_SIGNAL)
    clearSigner()
    installTestSigner(recipient.sk)
    const result = await decryptCallSignal(sender.pk, event.content)
    expect(result).toEqual(ANSWER_SIGNAL)
  })

  it('round-trips an ice-candidate signal', async () => {
    const sender = makeKeypair()
    const recipient = makeKeypair()
    installTestSigner(sender.sk)
    const event = await buildCallSignalEvent(recipient.pk, ICE_SIGNAL)
    clearSigner()
    installTestSigner(recipient.sk)
    const result = await decryptCallSignal(sender.pk, event.content)
    expect(result).toEqual(ICE_SIGNAL)
  })

  it('round-trips a call-end signal with reason', async () => {
    const sender = makeKeypair()
    const recipient = makeKeypair()
    installTestSigner(sender.sk)
    const event = await buildCallSignalEvent(recipient.pk, END_SIGNAL)
    clearSigner()
    installTestSigner(recipient.sk)
    const result = await decryptCallSignal(sender.pk, event.content)
    expect(result).toEqual(END_SIGNAL)
  })

  it('returns null when decrypted with the wrong key', async () => {
    const sender = makeKeypair()
    const recipient = makeKeypair()
    const wrong = makeKeypair()
    installTestSigner(sender.sk)
    const event = await buildCallSignalEvent(recipient.pk, OFFER_SIGNAL)
    clearSigner()
    installTestSigner(wrong.sk)
    const result = await decryptCallSignal(sender.pk, event.content)
    expect(result).toBeNull()
  })

  it('returns null for empty string content', async () => {
    const kp = makeKeypair()
    installTestSigner(kp.sk)
    const result = await decryptCallSignal(kp.pk, '')
    expect(result).toBeNull()
  })

  it('returns null for plaintext non-JSON content', async () => {
    const kp = makeKeypair()
    installTestSigner(kp.sk)
    const result = await decryptCallSignal(kp.pk, 'not encrypted at all')
    expect(result).toBeNull()
  })

  it('returns null if decrypted payload is missing type', async () => {
    const sender = makeKeypair()
    const recipient = makeKeypair()
    // Encrypt a payload without 'type' using raw nip04 directly
    const { nip04 } = await import('nostr-tools')
    const malformed = await nip04.encrypt(sender.sk, recipient.pk, JSON.stringify({ callId: 'x' }))
    installTestSigner(recipient.sk)
    const result = await decryptCallSignal(sender.pk, malformed)
    expect(result).toBeNull()
  })

  it('returns null if decrypted payload is missing callId', async () => {
    const sender = makeKeypair()
    const recipient = makeKeypair()
    const { nip04 } = await import('nostr-tools')
    const malformed = await nip04.encrypt(sender.sk, recipient.pk, JSON.stringify({ type: 'call-offer' }))
    installTestSigner(recipient.sk)
    const result = await decryptCallSignal(sender.pk, malformed)
    expect(result).toBeNull()
  })
})

// ─── ICE_SERVERS ─────────────────────────────────────────────────────────────

describe('ICE_SERVERS', () => {
  it('contains at least one entry', () => {
    expect(ICE_SERVERS.length).toBeGreaterThan(0)
  })

  it('every entry has a urls property', () => {
    for (const server of ICE_SERVERS) {
      expect(server.urls).toBeDefined()
    }
  })

  it('all entries use the stun: scheme', () => {
    for (const server of ICE_SERVERS) {
      const urls = Array.isArray(server.urls) ? server.urls : [server.urls]
      for (const url of urls) {
        expect(url).toMatch(/^stun:/)
      }
    }
  })
})

// ─── group signal extension ──────────────────────────────────────────────────

describe('group signal extension', () => {
  beforeEach(() => {
    installTestSigner(makeKeypair().sk)
  })

  afterEach(() => {
    clearSigner()
  })

  it('accepts a signal with a valid groupId and preserves it through encrypt/decrypt', async () => {
    const me = getSigner()!.pubkey
    const event = await buildCallSignalEvent(me, { type: 'call-offer', callId: 'c1', groupId: 'g1', mediaType: 'audio', sdp: 'sdp' })
    const parsed = await decryptCallSignal(me, event.content)
    expect(parsed).not.toBeNull()
    expect(parsed!.groupId).toBe('g1')
  })

  it('rejects invalid groupId values', async () => {
    const me = getSigner()!.pubkey
    for (const groupId of ['', 'x'.repeat(129), 42 as unknown as string]) {
      const event = await buildCallSignalEvent(me, { type: 'call-offer', callId: 'c1', groupId, sdp: 'sdp' })
      expect(await decryptCallSignal(me, event.content)).toBeNull()
    }
  })

  it('isGroupSignal detects the groupId marker', () => {
    expect(isGroupSignal({ type: 'call-end', callId: 'c' })).toBe(false)
    expect(isGroupSignal({ type: 'call-end', callId: 'c', groupId: 'g' })).toBe(true)
  })
})

describe('shouldReplyBusy', () => {
  it.each([
    [false, true, 'none'],
    [true, false, 'none'],
    [true, true, 'group'],
    [true, false, 'dm'],
  ] as const)('returns %s for isIdle=%s activeCallType=%s', (expected, isIdle, act) => {
    expect(shouldReplyBusy(isIdle, act)).toBe(expected)
  })
})

// ─── isStaleCallSignal ───────────────────────────────────────────────────────

describe('isStaleCallSignal', () => {
  const NOW_MS = 1_000_000_000_000 // fixed clock so the boundary is exact
  const NOW_SEC = 1_000_000_000

  it('fresh events are not stale', () => {
    expect(isStaleCallSignal(NOW_SEC, NOW_MS)).toBe(false)
    expect(isStaleCallSignal(NOW_SEC - 30, NOW_MS)).toBe(false)
  })

  it('exactly 60 s old is not stale (strict boundary)', () => {
    expect(isStaleCallSignal(NOW_SEC - MAX_CALL_SIGNAL_AGE_SEC, NOW_MS)).toBe(false)
  })

  it('older than 60 s is stale', () => {
    expect(isStaleCallSignal(NOW_SEC - MAX_CALL_SIGNAL_AGE_SEC - 1, NOW_MS)).toBe(true)
    expect(isStaleCallSignal(NOW_SEC - 3600, NOW_MS)).toBe(true)
  })

  it('future-dated events are never stale', () => {
    expect(isStaleCallSignal(NOW_SEC + 300, NOW_MS)).toBe(false)
  })
})

// ─── NIP-44 call signals ─────────────────────────────────────────────────────

describe('NIP-44 call signals', () => {
  afterEach(() => clearSigner())

  it('sends NIP-44 by default', async () => {
    installTestSigner(makeKeypair().sk)
    const event = await buildCallSignalEvent(makeKeypair().pk, OFFER_SIGNAL)
    expect(event.content).not.toContain('?iv=')
  })

  it('still reads a NIP-04 signal from an older client', async () => {
    const sender = makeKeypair()
    const recipient = makeKeypair()
    installTestSigner(sender.sk)
    const event = await buildCallSignalEvent(recipient.pk, OFFER_SIGNAL, false)
    expect(event.content).toContain('?iv=')
    clearSigner()
    installTestSigner(recipient.sk)
    expect(await decryptCallSignal(sender.pk, event.content)).toEqual(OFFER_SIGNAL)
  })

  it('round-trips a NIP-44 signal', async () => {
    const sender = makeKeypair()
    const recipient = makeKeypair()
    installTestSigner(sender.sk)
    const event = await buildCallSignalEvent(recipient.pk, OFFER_SIGNAL)
    expect(event.content).not.toContain('?iv=')
    clearSigner()
    installTestSigner(recipient.sk)
    expect(await decryptCallSignal(sender.pk, event.content)).toEqual(OFFER_SIGNAL)
  })
})
