import { describe, it, expect, vi, afterEach } from 'vitest'
import { parseKeyBackup, fetchGroupKeys } from '../lib/nostrSync'
import { buildGroupKeyBackupEvent, fetchEvents } from '../lib/nostr'
import { installTestSigner } from '../test/signer'
import { clearSigner } from '../lib/signer'

const K1 = '1'.repeat(64)
const K2 = '2'.repeat(64)

describe('parseKeyBackup', () => {
  it('accepts the legacy bare-hex format as a single-key list', () => {
    expect(parseKeyBackup(K1)).toEqual([K1])
    expect(parseKeyBackup(`  ${K1}  `)).toEqual([K1])
  })

  it('accepts the JSON multi-key format', () => {
    expect(parseKeyBackup(JSON.stringify({ keys: [K1, K2] }))).toEqual([K1, K2])
  })

  it('rejects garbage, empty lists, and non-hex entries', () => {
    expect(parseKeyBackup('not a key')).toBeNull()
    expect(parseKeyBackup(JSON.stringify({ keys: [] }))).toBeNull()
    expect(parseKeyBackup(JSON.stringify({ keys: [K1, 'bad'] }))).toBeNull()
    expect(parseKeyBackup(JSON.stringify({ nope: true }))).toBeNull()
  })
})

describe('group key backups', () => {
  afterEach(() => clearSigner())

  it('are written with NIP-44 and read back', async () => {
    installTestSigner()
    const event = await buildGroupKeyBackupEvent('g1', [K1, K2])
    expect(event.content).not.toContain('?iv=')
    vi.mocked(fetchEvents).mockResolvedValueOnce([event])
    expect(await fetchGroupKeys(['wss://r'])).toEqual({ g1: [K1, K2] })
  })

  it('still read an old NIP-04 backup', async () => {
    const { signer } = installTestSigner()
    const event = await buildGroupKeyBackupEvent('g1', [K1])
    const content = await signer.nip04Encrypt(signer.pubkey, JSON.stringify({ keys: [K1] }))
    vi.mocked(fetchEvents).mockResolvedValueOnce([{ ...event, content }])
    expect(await fetchGroupKeys(['wss://r'])).toEqual({ g1: [K1] })
  })
})
