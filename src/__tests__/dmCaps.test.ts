import { describe, it, expect, vi, beforeEach } from 'vitest'
import type { Event } from 'nostr-tools'

const h = vi.hoisted(() => ({ fetchEvent: vi.fn(), publishEvent: vi.fn(), getPeerRelays: vi.fn() }))
vi.mock('../lib/peerRelays', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../lib/peerRelays')>()
  return { ...actual, getPeerRelays: h.getPeerRelays }
})
vi.mock('../lib/nostr', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../lib/nostr')>()
  return { ...actual, fetchEvent: h.fetchEvent, publishEvent: h.publishEvent }
})
vi.mock('../lib/signer', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../lib/signer')>()
  const signer = {
    pubkey: 'f'.repeat(64),
    caps: { nip04: true, nip44: true },
    signEvent: vi.fn(async (t: object) => ({ ...t, id: 'signed', pubkey: 'f'.repeat(64), sig: '' })),
  }
  return { ...actual, getSigner: () => signer, requireSigner: () => signer }
})

import { fetchDmCaps, parseDmRelayList, ensureOwnDmRelayList, resetDmCapsCache, DM_RELAY_LIST_KIND } from '../lib/dmCaps'

const PEER = 'a'.repeat(64)
const RELAYS = ['wss://r']

function listEvent(tags: string[][]): Event {
  return { id: 'e', pubkey: PEER, kind: DM_RELAY_LIST_KIND, created_at: 1, tags, content: '', sig: '' } as Event
}

beforeEach(() => {
  vi.clearAllMocks()
  vi.useRealTimers()
  resetDmCapsCache()
  h.getPeerRelays.mockResolvedValue({ read: [], write: [] })
})

describe('parseDmRelayList', () => {
  it('extracts relay tags, drops non-ws urls, caps at 4', () => {
    expect(parseDmRelayList(listEvent([
      ['relay', 'wss://a'], ['relay', 'http://evil'], ['relay', 'wss://b'],
      ['relay', 'wss://c'], ['relay', 'wss://d'], ['relay', 'wss://e'],
    ]))).toEqual(['wss://a', 'wss://b', 'wss://c', 'wss://d'])
  })
})

describe('fetchDmCaps', () => {
  it('peer with a 10050 is nip17-capable with its relays', async () => {
    h.fetchEvent.mockResolvedValue(listEvent([['relay', 'wss://dm']]))
    expect(await fetchDmCaps(PEER, RELAYS)).toEqual({ nip17: true, relays: ['wss://dm'] })
    expect(h.fetchEvent).toHaveBeenCalledWith(RELAYS, { kinds: [DM_RELAY_LIST_KIND], authors: [PEER], limit: 1 })
  })

  it('peer without a 10050 is not capable, and the result is cached (one fetch)', async () => {
    h.fetchEvent.mockResolvedValue(null)
    expect(await fetchDmCaps(PEER, RELAYS)).toEqual({ nip17: false, relays: [] })
    await fetchDmCaps(PEER, RELAYS)
    expect(h.fetchEvent).toHaveBeenCalledTimes(1)
  })

  it('fetch failure degrades to not-capable but is not cached', async () => {
    h.fetchEvent.mockRejectedValueOnce(new Error('offline'))
    expect(await fetchDmCaps(PEER, RELAYS)).toEqual({ nip17: false, relays: [] })
    h.fetchEvent.mockResolvedValue(listEvent([['relay', 'wss://dm']]))
    expect(await fetchDmCaps(PEER, RELAYS)).toEqual({ nip17: true, relays: ['wss://dm'] })
  })

  it('a miss is looked up again after 10 minutes', async () => {
    vi.useFakeTimers()
    h.fetchEvent.mockResolvedValue(null)
    await fetchDmCaps(PEER, RELAYS)
    vi.advanceTimersByTime(11 * 60 * 1000)
    h.fetchEvent.mockResolvedValue(listEvent([['relay', 'wss://dm']]))
    expect((await fetchDmCaps(PEER, RELAYS)).nip17).toBe(true)
  })

  it("also asks the peer's own write relays", async () => {
    h.getPeerRelays.mockResolvedValue({ read: [], write: ['wss://theirs'] })
    h.fetchEvent.mockResolvedValue(null)
    await fetchDmCaps(PEER, RELAYS)
    expect(h.fetchEvent.mock.calls[0][0]).toEqual(['wss://r', 'wss://theirs'])
  })
})

describe('ensureOwnDmRelayList', () => {
  it('publishes when absent', async () => {
    h.fetchEvent.mockResolvedValue(null)
    await ensureOwnDmRelayList(['wss://mine'])
    expect(h.publishEvent).toHaveBeenCalledTimes(1)
  })

  it('lists at most 3 DM relays (NIP-17 asks for 1 to 3)', async () => {
    h.fetchEvent.mockResolvedValue(null)
    await ensureOwnDmRelayList(['wss://1', 'wss://2', 'wss://3', 'wss://4'])
    const published = h.publishEvent.mock.calls[0][1] as Event
    expect(published.tags).toEqual([['relay', 'wss://1'], ['relay', 'wss://2'], ['relay', 'wss://3']])
  })

  it('does not republish when one exists and matches the current relay set', async () => {
    h.fetchEvent.mockResolvedValue(listEvent([['relay', 'wss://mine']]))
    await ensureOwnDmRelayList(['wss://mine'])
    expect(h.publishEvent).not.toHaveBeenCalled()
  })

  it('republishes when the existing relay set differs from the current one', async () => {
    h.fetchEvent.mockResolvedValue(listEvent([['relay', 'wss://old']]))
    await ensureOwnDmRelayList(['wss://mine'])
    expect(h.publishEvent).toHaveBeenCalledTimes(1)
  })
})
