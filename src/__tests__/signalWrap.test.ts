import { it, expect, afterEach } from 'vitest'
import { generateSecretKey, getPublicKey, verifyEvent } from 'nostr-tools'
import { LocalSigner, setSigner, clearSigner } from '../lib/signer'
import { openSignal, EPHEMERAL_WRAP_KIND, buildGiftWraps } from '../lib/giftWrap'
import { buildCallSignalEvent, decryptCallSignal, CALL_SIGNAL_KIND } from '../lib/webrtc'
import { buildReadReceiptEvent, parseReadReceiptEvent, READ_RECEIPT_KIND } from '../lib/readReceipts'
import { buildTypingEvent, TYPING_INDICATOR_KIND } from '../lib/nostr'

const skAlice = generateSecretKey()
const skBob = generateSecretKey()
const ALICE = getPublicKey(skAlice)
const BOB = getPublicKey(skBob)
const asAlice = () => setSigner(new LocalSigner(new Uint8Array(skAlice)))
const asBob = () => setSigner(new LocalSigner(new Uint8Array(skBob)))

afterEach(() => clearSigner())

it('wraps a call signal so relays see only the recipient, and Bob still gets it from Alice', async () => {
  asAlice()
  const wrap = await buildCallSignalEvent(BOB, { type: 'call-offer', callId: 'c1', mediaType: 'audio', sdp: 'sdp' })
  expect(wrap.kind).toBe(EPHEMERAL_WRAP_KIND)
  expect(wrap.pubkey).not.toBe(ALICE)
  expect(wrap.tags).toEqual([['p', BOB]])
  expect(verifyEvent(wrap)).toBe(true)

  asBob()
  const inner = await openSignal(wrap)
  expect(inner?.kind).toBe(CALL_SIGNAL_KIND)
  expect(inner?.pubkey).toBe(ALICE)
  expect(await decryptCallSignal(inner!.pubkey, inner!.content)).toMatchObject({ type: 'call-offer', callId: 'c1' })
})

it('wraps read receipts and DM typing too', async () => {
  asAlice()
  const receipt = await buildReadReceiptEvent(BOB, 1234)
  const typing = await buildTypingEvent('dm', BOB)
  expect([receipt.kind, typing.kind]).toEqual([EPHEMERAL_WRAP_KIND, EPHEMERAL_WRAP_KIND])
  asBob()
  const r = await openSignal(receipt)
  expect(r?.kind).toBe(READ_RECEIPT_KIND)
  expect(await parseReadReceiptEvent(r!)).toBe(1234)
  expect((await openSignal(typing))?.kind).toBe(TYPING_INDICATOR_KIND)
})

it('passes plain signals through, and refuses wraps it cannot open or that hold something else', async () => {
  asAlice()
  const channelTyping = await buildTypingEvent('channel', 'e'.repeat(64))
  expect(await openSignal(channelTyping)).toBe(channelTyping)

  const forEve = await buildCallSignalEvent(getPublicKey(generateSecretKey()), { type: 'call-end', callId: 'c1' })
  asBob()
  expect(await openSignal(forEve)).toBeNull()

  // A chat message re-labelled as an ephemeral wrap is not a live signal.
  asAlice()
  const { wrapForRecipient } = await buildGiftWraps(BOB, 'hi')
  asBob()
  expect(await openSignal({ ...wrapForRecipient, kind: EPHEMERAL_WRAP_KIND })).toBeNull()
})
