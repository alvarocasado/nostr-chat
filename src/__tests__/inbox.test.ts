import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { finalizeEvent, generateSecretKey, getPublicKey, nip04 } from 'nostr-tools'
import type { Event } from 'nostr-tools'
import { extractRootChatId, extractGroupId, processChannelEvent, processDMEvent, processGroupEvent, resetInboxDedup, ensureProfile, HELD_INVITE_TAG, joinHeldGroupInvites } from '../lib/inbox'
import { useNostrStore } from '../store/nostrStore'
import { fireNotification } from '../lib/notifications'
import { installTestSigner } from '../test/signer'
import { clearSigner } from '../lib/signer'
import { fetchEvent, publishEvent } from '../lib/nostr'
import { serializeCallStart } from '../lib/groupCall'
import { generateGroupKey, encryptWithGroupKey } from '../lib/groupCrypto'
import { serializeCallLog } from '../lib/callLog'

vi.mock('../lib/nostr', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../lib/nostr')>()
  return { ...actual, fetchEvent: vi.fn().mockResolvedValue(null), publishEvent: vi.fn().mockResolvedValue(undefined) }
})
vi.mock('../lib/notifications', () => ({ fireNotification: vi.fn() }))
vi.mock('../lib/peerRelays', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../lib/peerRelays')>()
  return { ...actual, getPeerRelays: vi.fn().mockResolvedValue({ read: [], write: ['wss://authorwrite'] }) }
})

const RELAYS = ['wss://relay.test']

function makeChannelEvent(sk: Uint8Array, channelId: string, content: string, createdAt = 1000): Event {
  return finalizeEvent({
    kind: 42,
    created_at: createdAt,
    tags: [['e', channelId, RELAYS[0], 'root']],
    content,
  }, sk)
}

afterEach(() => {
  clearSigner()
})

beforeEach(() => {
  vi.clearAllMocks()
  resetInboxDedup()
  useNostrStore.setState({
    publicKey: 'me'.padEnd(64, '0'),
    npub: null,
    relays: RELAYS,
    channels: [{ id: 'chan1', name: 'general', creatorPubkey: 'p', relayUrl: RELAYS[0], unread: 0, mentions: 0 }],
    contacts: [],
    blockedPubkeys: [],
    dismissedRequests: {},
    groups: [],
    groupKeys: {},
    activeChatId: null,
    activeChatType: null,
    messages: {},
    profiles: {},
    seenAt: {},
  })
})

describe('extractRootChatId', () => {
  it('returns the root-marked e tag', () => {
    const tags = [['e', 'reply-id', '', 'reply'], ['e', 'root-id', 'wss://r', 'root']]
    expect(extractRootChatId(tags)).toBe('root-id')
  })

  it('falls back to the first e tag when no root marker exists', () => {
    const tags = [['p', 'somebody'], ['e', 'first-id']]
    expect(extractRootChatId(tags)).toBe('first-id')
  })

  it('returns null when there is no e tag', () => {
    expect(extractRootChatId([['p', 'somebody']])).toBeNull()
  })
})

describe('processChannelEvent', () => {
  it('adds the message and increments unread for an inactive channel', async () => {
    const sk = generateSecretKey()
    const event = makeChannelEvent(sk, 'chan1', 'hello world')
    await processChannelEvent(event, 'chan1', RELAYS, { live: true })

    const state = useNostrStore.getState()
    expect(state.messages['chan1']).toHaveLength(1)
    expect(state.messages['chan1'][0].content).toBe('hello world')
    expect(state.channels[0].unread).toBe(1)
    expect(state.channels[0].lastMessage).toBe('hello world')
  })

  it('runs side effects only once when the same event is delivered twice', async () => {
    const sk = generateSecretKey()
    const event = makeChannelEvent(sk, 'chan1', 'hello again')
    await processChannelEvent(event, 'chan1', RELAYS, { live: true })
    await processChannelEvent(event, 'chan1', RELAYS, { live: true })

    const state = useNostrStore.getState()
    expect(state.messages['chan1']).toHaveLength(1)
    expect(state.channels[0].unread).toBe(1)
  })

  it('does not count backfilled events older than seenAt as unread', async () => {
    useNostrStore.setState({ seenAt: { chan1: 5000 } })
    const sk = generateSecretKey()
    const event = makeChannelEvent(sk, 'chan1', 'old history', 1000)
    await processChannelEvent(event, 'chan1', RELAYS, { live: false })

    const state = useNostrStore.getState()
    expect(state.messages['chan1']).toHaveLength(1)
    expect(state.channels[0].unread).toBe(0)
  })

  it('counts backfilled events newer than seenAt as unread', async () => {
    useNostrStore.setState({ seenAt: { chan1: 500 } })
    const sk = generateSecretKey()
    const event = makeChannelEvent(sk, 'chan1', 'while away', 1000)
    await processChannelEvent(event, 'chan1', RELAYS, { live: false })

    expect(useNostrStore.getState().channels[0].unread).toBe(1)
  })
})

describe('processDMEvent', () => {
  it('decrypts an incoming DM, stores it, and creates the contact', async () => {
    const senderSk = generateSecretKey()
    const senderPk = getPublicKey(senderSk)
    const mySk = generateSecretKey()
    const { signer } = installTestSigner(mySk)
    const myPk = signer.pubkey
    useNostrStore.setState({ publicKey: myPk })

    const encrypted = await nip04.encrypt(senderSk, myPk, 'secret hi')
    const event = finalizeEvent({
      kind: 4,
      created_at: 1000,
      tags: [['p', myPk]],
      content: encrypted,
    }, senderSk)

    await processDMEvent(event, myPk, RELAYS, { live: true })

    const state = useNostrStore.getState()
    expect(state.messages[senderPk]).toHaveLength(1)
    expect(state.messages[senderPk][0].content).toBe('secret hi')
    const contact = state.contacts.find(c => c.pubkey === senderPk)
    expect(contact?.unread).toBe(1)
    expect(contact?.lastMessage).toBe('secret hi')
    expect(contact?.pending).toBe(true)
  })

  it('handles group invite payloads: adds the group, sets the key, publishes a backup, and creates no chat message', async () => {
    const senderSk = generateSecretKey()
    const senderPk = getPublicKey(senderSk)
    const mySk = generateSecretKey()
    const { signer } = installTestSigner(mySk)
    const myPk = signer.pubkey
    useNostrStore.setState({ publicKey: myPk, contacts: [{ pubkey: senderPk }] })

    const payload = JSON.stringify({ type: 'group_invite', groupId: 'g', groupKeyHex: 'k', groupName: 'n' })
    const encrypted = await nip04.encrypt(senderSk, myPk, payload)
    const event = finalizeEvent({
      kind: 4,
      created_at: 1000,
      tags: [['p', myPk]],
      content: encrypted,
    }, senderSk)

    await processDMEvent(event, myPk, RELAYS, { live: true })

    const state = useNostrStore.getState()
    expect(state.groups.find(grp => grp.id === 'g')?.name).toBe('n')
    expect(state.groupKeys['g']).toBe('k')
    expect(state.messages[senderPk]).toBeUndefined()
    expect(publishEvent).toHaveBeenCalledTimes(1)
  })

  it('handles a repeated group invite once: no duplicate group, single backup publish', async () => {
    const senderSk = generateSecretKey()
    const mySk = generateSecretKey()
    const { signer } = installTestSigner(mySk)
    const myPk = signer.pubkey
    useNostrStore.setState({ publicKey: myPk, contacts: [{ pubkey: getPublicKey(senderSk) }] })

    const payload = JSON.stringify({ type: 'group_invite', groupId: 'g', groupKeyHex: 'k', groupName: 'n' })
    const encrypted = await nip04.encrypt(senderSk, myPk, payload)
    const event = finalizeEvent({
      kind: 4,
      created_at: 1000,
      tags: [['p', myPk]],
      content: encrypted,
    }, senderSk)

    await processDMEvent(event, myPk, RELAYS, { live: true })
    await processDMEvent(event, myPk, RELAYS, { live: false })

    const state = useNostrStore.getState()
    expect(state.groups.filter(grp => grp.id === 'g')).toHaveLength(1)
    expect(publishEvent).toHaveBeenCalledTimes(1)
  })
})

describe('processDMEvent — group invite from a stranger', () => {
  it('is held as a message request and joined only after Accept', async () => {
    const senderSk = generateSecretKey()
    const senderPk = getPublicKey(senderSk)
    const { signer } = installTestSigner(generateSecretKey())
    const myPk = signer.pubkey
    useNostrStore.setState({ publicKey: myPk })

    const payload = JSON.stringify({ type: 'group_invite', groupId: 'g', groupKeyHex: 'k', groupName: 'n' })
    const event = finalizeEvent({
      kind: 4, created_at: 1000, tags: [['p', myPk]], content: await nip04.encrypt(senderSk, myPk, payload),
    }, senderSk)
    await processDMEvent(event, myPk, RELAYS, { live: true })

    let state = useNostrStore.getState()
    expect(state.groups).toHaveLength(0)
    expect(state.groupKeys['g']).toBeUndefined()
    expect(publishEvent).not.toHaveBeenCalled()
    expect(state.contacts.find(c => c.pubkey === senderPk)?.pending).toBe(true)
    const held = state.messages[senderPk]?.[0]
    expect(held?.content).toBe('Invited you to the group "n". Accept to join.')
    expect(held?.tags.find(t => t[0] === HELD_INVITE_TAG)?.[1]).toBe(payload)

    state.acceptMessageRequest(senderPk)
    await joinHeldGroupInvites(senderPk)
    state = useNostrStore.getState()
    expect(state.groups.find(g => g.id === 'g')?.creatorPubkey).toBe(senderPk)
    expect(state.groupKeys['g']).toBe('k')
    expect(publishEvent).toHaveBeenCalledTimes(1)
  })
})

describe('processDMEvent — request gate', () => {
  async function incomingDM(text: string, createdAt = 1000) {
    const senderSk = generateSecretKey()
    const senderPk = getPublicKey(senderSk)
    const mySk = generateSecretKey()
    const { signer } = installTestSigner(mySk)
    const myPk = signer.pubkey
    useNostrStore.setState({ publicKey: myPk })
    const encrypted = await nip04.encrypt(senderSk, myPk, text)
    const event = finalizeEvent({ kind: 4, created_at: createdAt, tags: [['p', myPk]], content: encrypted }, senderSk)
    return { event, senderPk, myPk }
  }

  it('drops events from a blocked sender entirely', async () => {
    const { event, senderPk, myPk } = await incomingDM('blocked hello')
    useNostrStore.setState({ blockedPubkeys: [senderPk], contacts: [] })
    await processDMEvent(event, myPk, RELAYS, { live: true })
    const s = useNostrStore.getState()
    expect(s.messages[senderPk]).toBeUndefined()
    expect(s.contacts.find(c => c.pubkey === senderPk)).toBeUndefined()
  })

  it('drops a dismissed sender message older than the dismissal', async () => {
    const old = await incomingDM('old', 500)
    useNostrStore.setState({ dismissedRequests: { [old.senderPk]: 1000 }, contacts: [], messages: {} })
    await processDMEvent(old.event, old.myPk, RELAYS, { live: false })
    expect(useNostrStore.getState().contacts.find(c => c.pubkey === old.senderPk)).toBeUndefined()
    expect(useNostrStore.getState().messages[old.senderPk]).toBeUndefined()
  })

  it('reopens a request for a dismissed sender message newer than the dismissal', async () => {
    const fresh = await incomingDM('new message', 2000)
    useNostrStore.setState({ dismissedRequests: { [fresh.senderPk]: 1000 }, contacts: [], messages: {} })
    await processDMEvent(fresh.event, fresh.myPk, RELAYS, { live: true })
    const c = useNostrStore.getState().contacts.find(c => c.pubkey === fresh.senderPk)
    expect(c?.pending).toBe(true)
    expect(useNostrStore.getState().messages[fresh.senderPk]).toHaveLength(1)
  })

  it('creates a pending contact for an unknown sender and does not notify', async () => {
    vi.mocked(fireNotification).mockClear()
    const { event, senderPk, myPk } = await incomingDM('hi stranger')
    useNostrStore.setState({ contacts: [], blockedPubkeys: [], dismissedRequests: {} })
    await processDMEvent(event, myPk, RELAYS, { live: true })
    const c = useNostrStore.getState().contacts.find(c => c.pubkey === senderPk)
    expect(c?.pending).toBe(true)
    expect(useNostrStore.getState().messages[senderPk]).toHaveLength(1)
    expect(fireNotification).not.toHaveBeenCalled()
  })

  it('drops a dismissed sender message exactly at the dismissal timestamp', async () => {
    const at = await incomingDM('boundary', 1000)
    useNostrStore.setState({ dismissedRequests: { [at.senderPk]: 1000 }, contacts: [], messages: {} })
    await processDMEvent(at.event, at.myPk, RELAYS, { live: false })
    expect(useNostrStore.getState().contacts.find(c => c.pubkey === at.senderPk)).toBeUndefined()
  })

  it('notifies for an already-accepted contact', async () => {
    vi.mocked(fireNotification).mockClear()
    const { event, senderPk, myPk } = await incomingDM('hey again')
    useNostrStore.setState({ contacts: [{ pubkey: senderPk, pending: false }], blockedPubkeys: [], dismissedRequests: {} })
    await processDMEvent(event, myPk, RELAYS, { live: true })
    expect(fireNotification).toHaveBeenCalled()
  })
})

describe('processGroupEvent call-start control messages', () => {
  const GROUP_ID = 'grp1'

  async function makeGroupEvent(plaintext: string, key: string): Promise<Event> {
    const senderSk = generateSecretKey()
    const content = await encryptWithGroupKey(plaintext, key)
    return finalizeEvent({
      kind: 1042,
      created_at: 1000,
      tags: [['h', GROUP_ID, RELAYS[0]]],
      content,
    }, senderSk)
  }

  function seedGroup() {
    useNostrStore.setState({
      groups: [{ id: GROUP_ID, name: 'Test group', creatorPubkey: 'p', memberPubkeys: [], relayUrl: RELAYS[0], unread: 0 }],
    })
  }

  it('routes call-start: stores a call row and updates the preview', async () => {
    const key = generateGroupKey()
    seedGroup()
    const event = await makeGroupEvent(serializeCallStart('c1'), key)
    await processGroupEvent(event, GROUP_ID, [key], RELAYS, { live: false })

    const state = useNostrStore.getState()
    expect(state.messages[GROUP_ID]).toHaveLength(1)
    expect(state.messages[GROUP_ID][0].content).toBe(serializeCallStart('c1'))
    expect(state.groups.find(g => g.id === GROUP_ID)?.lastMessage).toBe('Call started')
  })

  it('treats malformed call-start payloads as normal messages', async () => {
    const key = generateGroupKey()
    seedGroup()
    const bad = JSON.stringify({ type: 'call-start', callId: '' })
    const event = await makeGroupEvent(bad, key)
    await processGroupEvent(event, GROUP_ID, [key], RELAYS, { live: false })

    expect((useNostrStore.getState().messages[GROUP_ID] ?? []).length).toBe(1)
  })
})

describe('ensureProfile routing', () => {
  it('ensureProfile fetches the author profile from author write relays + given relays', async () => {
    useNostrStore.setState({ profiles: {} })
    const fe = fetchEvent as unknown as { mock: { calls: unknown[][] } }
    ensureProfile('authorPk', ['wss://myread'])
    // ensureProfile is fire-and-forget through getPeerRelays; poll until the kind-0
    // fetch is issued (deterministic — a fixed setTimeout tick can race the chain).
    await vi.waitFor(() => {
      expect(fe.mock.calls.some(c => {
        const r = c[0] as string[]
        return r.includes('wss://myread') && r.includes('wss://authorwrite')
      })).toBe(true)
    })
  })
})

describe('processDMEvent call-log control messages', () => {
  async function incomingCallLog(plaintext: string, createdAt = 1000) {
    const senderSk = generateSecretKey()
    const senderPk = getPublicKey(senderSk)
    const mySk = generateSecretKey()
    const { signer } = installTestSigner(mySk)
    const myPk = signer.pubkey
    useNostrStore.setState({
      publicKey: myPk,
      // known, accepted contact so the request gate and pending-mute do not interfere
      contacts: [{ pubkey: senderPk, pending: false, unread: 0 }],
    })
    const encrypted = await nip04.encrypt(senderSk, myPk, plaintext)
    const event = finalizeEvent({ kind: 4, created_at: createdAt, tags: [['p', myPk]], content: encrypted }, senderSk)
    return { event, senderPk, myPk }
  }

  it('stores a missed call-log, sets the preview, counts unread, and notifies', async () => {
    const { event, senderPk, myPk } = await incomingCallLog(
      serializeCallLog({ callId: 'c1', mediaType: 'audio', outcome: 'missed' }))
    await processDMEvent(event, myPk, RELAYS, { live: true })

    const s = useNostrStore.getState()
    expect(s.messages[senderPk]).toHaveLength(1)
    const contact = s.contacts.find(c => c.pubkey === senderPk)
    expect(contact?.lastMessage).toBe('Missed voice call')
    expect(contact?.unread).toBe(1)
    expect(fireNotification).toHaveBeenCalledWith(
      senderPk, 'dm', expect.any(String), 'Missed voice call', undefined)
  })

  it('stores a completed call-log silently: preview updates, no unread, no notification', async () => {
    const { event, senderPk, myPk } = await incomingCallLog(
      serializeCallLog({ callId: 'c2', mediaType: 'video', outcome: 'completed', duration: 61 }))
    await processDMEvent(event, myPk, RELAYS, { live: true })

    const s = useNostrStore.getState()
    expect(s.messages[senderPk]).toHaveLength(1)
    const contact = s.contacts.find(c => c.pubkey === senderPk)
    expect(contact?.lastMessage).toBe('Video call · 1:01')
    expect(contact?.unread).toBe(0)
    expect(fireNotification).not.toHaveBeenCalled()
  })

  it('counts a backfilled missed call newer than seenAt (app was closed during the call)', async () => {
    const { event, senderPk, myPk } = await incomingCallLog(
      serializeCallLog({ callId: 'c3', mediaType: 'audio', outcome: 'missed' }), 2000)
    useNostrStore.setState({ seenAt: { [senderPk]: 1000 } })
    await processDMEvent(event, myPk, RELAYS, { live: false })

    expect(useNostrStore.getState().contacts.find(c => c.pubkey === senderPk)?.unread).toBe(1)
    expect(fireNotification).not.toHaveBeenCalled() // backfill never notifies
  })

  it('treats a malformed call-log as a normal text message', async () => {
    const bad = JSON.stringify({ type: 'call-log', callId: 'c4', mediaType: 'audio', outcome: 'exploded' })
    const { event, senderPk, myPk } = await incomingCallLog(bad)
    await processDMEvent(event, myPk, RELAYS, { live: true })

    const s = useNostrStore.getState()
    expect(s.messages[senderPk]).toHaveLength(1)
    expect(s.contacts.find(c => c.pubkey === senderPk)?.unread).toBe(1)
  })
})

describe('extractGroupId', () => {
  it('returns the h tag value, ignoring e tags', () => {
    expect(extractGroupId([['e', 'reply-id', '', 'reply'], ['h', 'group-uuid']])).toBe('group-uuid')
  })

  it('returns null when there is no h tag', () => {
    expect(extractGroupId([['e', 'x'], ['p', 'y']])).toBeNull()
    expect(extractGroupId([])).toBeNull()
  })

  it('returns null for a malformed h tag with no value', () => {
    expect(extractGroupId([['h']])).toBeNull()
  })
})
