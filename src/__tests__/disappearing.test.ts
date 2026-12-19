import { describe, it, expect, vi, beforeEach } from 'vitest'
import { generateSecretKey, getPublicKey } from 'nostr-tools'
import { LocalSigner, setSigner } from '../lib/signer'
import { buildGiftWraps } from '../lib/giftWrap'
import { useNostrStore, type Message } from '../store/nostrStore'
import { expirationOf, isExpired, expirationTags, fuzzWrapExpiry, WRAP_EXPIRY_FUZZ_S, serializeTimerNotice, parseTimerNotice } from '../lib/expiry'

vi.mock('../lib/nostr', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../lib/nostr')>()
  return { ...actual, publishEvent: vi.fn().mockResolvedValue(undefined), fetchEvent: vi.fn().mockResolvedValue(null) }
})
vi.mock('../lib/privateSend', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../lib/privateSend')>()
  return {
    ...actual,
    sendPrivate: vi.fn().mockResolvedValue(undefined),
    buildPrivateSend: vi.fn().mockResolvedValue({ msgId: 'notice1', createdAt: 1000, kind: 14, publishables: [] }),
    publishPrivateSend: vi.fn().mockResolvedValue(undefined),
  }
})

import { buildDMEvent, buildGroupMessageEvent } from '../lib/nostr'
import { processGiftWrap, processDMEvent, processGroupEvent, resetInboxDedup } from '../lib/inbox'
import { encryptWithGroupKey, generateGroupKey } from '../lib/groupCrypto'
import { sendPrivate, buildPrivateSend, publishPrivateSend } from '../lib/privateSend'
import { sendDM, shareDisappearingTimer } from '../hooks/useNostrSubscriptions'

const skAlice = generateSecretKey()
const skBob = generateSecretKey()
const ALICE = getPublicKey(skAlice)
const BOB = getPublicKey(skBob)
const RELAYS = ['wss://r']
const now = () => Math.floor(Date.now() / 1000)

function asAlice() { setSigner(new LocalSigner(new Uint8Array(skAlice))) }
function asBob() { setSigner(new LocalSigner(new Uint8Array(skBob))) }

beforeEach(() => {
  vi.clearAllMocks()
  resetInboxDedup()
  useNostrStore.setState({
    publicKey: BOB,
    messages: {}, contacts: [], profiles: {}, blockedPubkeys: [], dismissedRequests: {}, seenAt: {},
    groups: [], editedMessages: {}, reactions: {}, disappearingTimers: {}, disappearingTimerSetAt: {},
  })
})

describe('expiry helpers', () => {
  it('reads, checks and builds the expiration tag', () => {
    expect(expirationOf([['p', 'x'], ['expiration', '1700000000']])).toBe(1700000000)
    expect(expirationOf([['expiration', 'soon']])).toBeUndefined()
    expect(isExpired([['expiration', '100']], 100)).toBe(true)
    expect(isExpired([['expiration', '101']], 100)).toBe(false)
    expect(isExpired([], 100)).toBe(false)
    expect(expirationTags(3600, 100)).toEqual([['expiration', '3700']])
    expect(expirationTags(undefined, 100)).toEqual([])
  })

  it('fuzzes the wrap expiry: never earlier, hour-rounded, within the fuzz window', () => {
    expect(fuzzWrapExpiry(3601, () => 0)).toBe(7200)
    expect(fuzzWrapExpiry(3600, () => 0)).toBe(3600)
    const late = fuzzWrapExpiry(3600, () => 0.999999)
    expect(late % 3600).toBe(0)
    expect(late).toBeLessThanOrEqual(3600 + WRAP_EXPIRY_FUZZ_S)
  })
})

describe('receiving disappearing messages', () => {
  it('puts the expiration on the gift wrap and keeps a message that has not expired', async () => {
    asAlice()
    const exp = String(now() + 3600)
    const { rumorId, wrapForRecipient } = await buildGiftWraps(BOB, 'see you soon', [['expiration', exp]])
    const wrapExp = expirationOf(wrapForRecipient.tags)!
    expect(wrapExp).toBeGreaterThanOrEqual(Number(exp))
    expect(wrapExp % 3600).toBe(0)
    asBob()
    await processGiftWrap(wrapForRecipient, BOB, RELAYS, { live: false })
    const msgs = useNostrStore.getState().messages[ALICE] ?? []
    expect(msgs.map(m => m.id)).toEqual([rumorId])
    expect(msgs[0].tags).toContainEqual(['expiration', exp])
  })

  it('drops a gift-wrapped message whose time has passed', async () => {
    asAlice()
    const { wrapForRecipient } = await buildGiftWraps(BOB, 'old secret', [['expiration', String(now() - 1)]])
    asBob()
    await processGiftWrap(wrapForRecipient, BOB, RELAYS, { live: false })
    expect(useNostrStore.getState().messages[ALICE]).toBeUndefined()
  })

  it('drops an old-style kind 4 message whose time has passed', async () => {
    asAlice()
    const event = await buildDMEvent(BOB, 'old secret', [['expiration', String(now() - 1)]])
    asBob()
    await processDMEvent(event, BOB, RELAYS, { live: false })
    expect(useNostrStore.getState().messages[ALICE]).toBeUndefined()
  })
})

describe('wrap expiry does not link the two copies', () => {
  it('draws a separate wrap expiry for each copy, never the exact time', async () => {
    asAlice()
    const exp = now() + 3601
    const rand = vi.spyOn(Math, 'random')
    rand.mockReturnValueOnce(0.1).mockReturnValueOnce(0.5).mockReturnValueOnce(0.1).mockReturnValueOnce(0.9)
      .mockReturnValueOnce(0.2).mockReturnValueOnce(0.3)
    const { wrapForRecipient, wrapForSelf } = await buildGiftWraps(BOB, 'hi', [['expiration', String(exp)]])
    rand.mockRestore()
    const a = expirationOf(wrapForRecipient.tags)!
    const b = expirationOf(wrapForSelf.tags)!
    expect(a).not.toBe(exp)
    expect(a).not.toBe(b)
  })
})

describe('sweepExpired', () => {
  const msg = (id: string, createdAt: number, tags: string[][] = []): Message =>
    ({ id, pubkey: ALICE, content: id, createdAt, tags, kind: 14, decrypted: true })

  it('removes expired messages, their edits and the preview that showed them', () => {
    useNostrStore.setState({
      messages: { [ALICE]: [msg('keep', 10), msg('gone', 20, [['expiration', String(now() - 5)]])] },
      editedMessages: { gone: { by: ALICE, content: 'edited secret', at: 21 } },
      contacts: [{ pubkey: ALICE, lastMessage: 'gone', lastMessageAt: 20 }],
    })
    useNostrStore.getState().sweepExpired()
    const s = useNostrStore.getState()
    expect(s.messages[ALICE].map(m => m.id)).toEqual(['keep'])
    expect(s.editedMessages.gone).toBeUndefined()
    expect(s.contacts[0].lastMessage).toBeUndefined()
  })

  it('leaves messages that have not expired alone', () => {
    const list = [msg('later', 20, [['expiration', String(now() + 60)]])]
    useNostrStore.setState({ messages: { [ALICE]: list }, contacts: [{ pubkey: ALICE, lastMessage: 'later', lastMessageAt: 20 }] })
    useNostrStore.getState().sweepExpired()
    expect(useNostrStore.getState().messages[ALICE]).toBe(list)
    expect(useNostrStore.getState().contacts[0].lastMessage).toBe('later')
  })
})

describe('sending in a chat with a timer', () => {
  it('tags edits, deletes and reactions with the chat timer', async () => {
    useNostrStore.getState().setDisappearingTimer(ALICE, 3600)
    await sendDM('{"type":"edit"}', ALICE)
    const tags = vi.mocked(sendPrivate).mock.calls[0][2] as string[][]
    expect(Number(expirationOf(tags)) - now()).toBeGreaterThan(3590)
  })

  it('sends with no expiration when the timer is off', async () => {
    useNostrStore.getState().setDisappearingTimer(ALICE, 3600)
    useNostrStore.getState().setDisappearingTimer(ALICE, 0)
    await sendDM('hi', ALICE)
    expect(vi.mocked(sendPrivate).mock.calls[0][2]).toEqual([])
    expect(useNostrStore.getState().disappearingTimers).toEqual({})
  })
})

describe('sharing the timer with the other side', () => {
  it('accepts only the offered timers in a notice', () => {
    expect(parseTimerNotice(serializeTimerNotice(86400))).toBe(86400)
    expect(parseTimerNotice(serializeTimerNotice(0))).toBe(0)
    expect(parseTimerNotice('{"type":"disappearing-timer","seconds":5}')).toBeNull()
    expect(parseTimerNotice('hello')).toBeNull()
  })

  it("adopts a contact's timer and keeps the change as a row, without an unread count", async () => {
    useNostrStore.setState({ contacts: [{ pubkey: ALICE, unread: 0 }] })
    asAlice()
    const { rumorId, wrapForRecipient } = await buildGiftWraps(BOB, serializeTimerNotice(86400))
    asBob()
    await processGiftWrap(wrapForRecipient, BOB, RELAYS, { live: true })
    const s = useNostrStore.getState()
    expect(s.disappearingTimers[ALICE]).toBe(86400)
    expect(s.messages[ALICE].map(m => m.id)).toEqual([rumorId])
    expect(s.contacts[0].unread ?? 0).toBe(0)
  })

  it("ignores a stranger's timer and doesn't open a request for it", async () => {
    asAlice()
    const { wrapForRecipient } = await buildGiftWraps(BOB, serializeTimerNotice(3600))
    asBob()
    await processGiftWrap(wrapForRecipient, BOB, RELAYS, { live: true })
    const s = useNostrStore.getState()
    expect(s.disappearingTimers[ALICE]).toBeUndefined()
    expect(s.contacts).toEqual([])
  })

  it('never lets an older change undo a newer one', () => {
    const { setDisappearingTimer } = useNostrStore.getState()
    setDisappearingTimer(ALICE, 3600, 200)
    setDisappearingTimer(ALICE, 0, 100)
    expect(useNostrStore.getState().disappearingTimers[ALICE]).toBe(3600)
  })

  it('sets the timer, sends the notice and shows it in the thread', async () => {
    await shareDisappearingTimer(ALICE, 604800)
    expect(vi.mocked(buildPrivateSend)).toHaveBeenCalledWith(ALICE, serializeTimerNotice(604800))
    expect(vi.mocked(publishPrivateSend)).toHaveBeenCalled()
    const s = useNostrStore.getState()
    expect(s.disappearingTimers[ALICE]).toBe(604800)
    expect(s.messages[ALICE].map(m => m.id)).toEqual(['notice1'])
  })
})

describe('key-based groups', () => {
  const GROUP = 'group-1'
  const KEY = generateGroupKey()
  const groupEvent = async (content: string, tags: string[][] = []) =>
    buildGroupMessageEvent(await encryptWithGroupKey(content, KEY), GROUP, 'wss://r', undefined, tags)

  beforeEach(() => {
    useNostrStore.setState({
      groups: [{ id: GROUP, name: 'G', creatorPubkey: ALICE, memberPubkeys: [ALICE, BOB], relayUrl: 'wss://r' }],
      groupKeys: { [GROUP]: KEY },
    })
  })

  it('drops a group message whose time has passed and keeps one that has not', async () => {
    asAlice()
    const old = await groupEvent('old secret', [['expiration', String(now() - 1)]])
    const fresh = await groupEvent('see you soon', [['expiration', String(now() + 3600)]])
    asBob()
    await processGroupEvent(old, GROUP, [KEY], RELAYS, { live: false })
    await processGroupEvent(fresh, GROUP, [KEY], RELAYS, { live: false })
    expect(useNostrStore.getState().messages[GROUP].map(m => m.id)).toEqual([fresh.id])
  })

  it("adopts a member's timer and ignores one from someone outside the group", async () => {
    asAlice()
    const fromMember = await groupEvent(serializeTimerNotice(86400))
    setSigner(new LocalSigner(generateSecretKey()))
    const fromOutsider = await groupEvent(serializeTimerNotice(3600))
    asBob()
    await processGroupEvent(fromOutsider, GROUP, [KEY], RELAYS, { live: true })
    expect(useNostrStore.getState().disappearingTimers[GROUP]).toBeUndefined()
    await processGroupEvent(fromMember, GROUP, [KEY], RELAYS, { live: true })
    expect(useNostrStore.getState().disappearingTimers[GROUP]).toBe(86400)
    expect(useNostrStore.getState().messages[GROUP].map(m => m.id)).toEqual([fromMember.id])
  })
})
