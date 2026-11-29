import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { generateSecretKey } from 'nostr-tools'
import { openUserDb, closeUserDb, getUserDb } from '../lib/userDb'
import { messageToRecord } from '../lib/db'
import { openAtRest, resealAll, unsealRecord, unseal, clearAtRest, lockAtRest } from '../lib/atRest'
import { pageOlderFromDexie } from '../lib/history'
import { useNostrStore } from '../store/nostrStore'

const PK = 'b'.repeat(64)
const BLOB = JSON.stringify({ state: { groupKeys: { g: 'secret-group-key' } }, version: 0 })
const msg = { id: 'm1', pubkey: 'p', content: 'meet at 6', createdAt: 1000, tags: [['p', 'x']], kind: 14 }

async function rawDump(): Promise<string> {
  const db = getUserDb()!
  return JSON.stringify([await db.settings.toArray(), await db.messages.toArray()])
}

beforeEach(async () => {
  clearAtRest()
  const db = openUserDb(PK)
  await db.settings.put({ key: 'nostr-chat-storage', value: BLOB })
  await db.messages.put(messageToRecord('chat1', msg))
})
afterEach(async () => {
  clearAtRest()
  // Close first so a store write still in flight sees no DB rather than a deleted one.
  const db = getUserDb()
  closeUserDb()
  await db?.delete()
})

describe('history at rest in passphrase mode', () => {
  it('seals history and the state blob, opens them only with the nsec, and can turn back to plaintext', async () => {
    const sk = generateSecretKey()
    await openAtRest(sk)
    await resealAll(true)

    const dump = await rawDump()
    expect(dump).not.toContain('meet at 6')
    expect(dump).not.toContain('secret-group-key')
    expect(await pageOlderFromDexie('chat1', 2000, 10)).toMatchObject([{ content: 'meet at 6', tags: [['p', 'x']] }])

    clearAtRest()  // a fresh, locked session
    const raw = (await getUserDb()!.messages.get('m1'))!
    expect(await unsealRecord(raw)).toBeNull()
    expect(await pageOlderFromDexie('chat1', 2000, 10)).toEqual([])

    await openAtRest(generateSecretKey())  // wrong key
    expect(await unseal((await getUserDb()!.settings.get('nostr-chat-storage'))!.value)).toBeNull()

    await openAtRest(sk)
    await resealAll(false)
    expect(await getUserDb()!.settings.get('nostr-chat-storage')).toEqual({ key: 'nostr-chat-storage', value: BLOB })
    expect((await getUserDb()!.messages.get('m1'))!.content).toBe('meet at 6')
  })

  it('writes nothing to the stored state while locked', async () => {
    lockAtRest()
    useNostrStore.setState({ contacts: [{ pubkey: 'c'.repeat(64) }] })
    await new Promise(r => setTimeout(r, 0))
    expect((await getUserDb()!.settings.get('nostr-chat-storage'))!.value).toBe(BLOB)
  })
})

describe('unlock screen', () => {
  it('opens sealed history: the state comes back only after the right passphrase', async () => {
    const { render, screen, fireEvent, waitFor } = await import('@testing-library/react')
    const { createElement } = await import('react')
    const { UnlockScreen } = await import('../components/Auth/UnlockScreen')
    const { setPassphrase } = await import('../lib/keyStore')
    const contact = { pubkey: 'd'.repeat(64) }
    await getUserDb()!.settings.put({ key: 'nostr-chat-storage', value: JSON.stringify({ state: { contacts: [contact] }, version: 0 }) })
    await setPassphrase(generateSecretKey(), 'correct horse')
    expect(await rawDump()).not.toContain('d'.repeat(64))

    lockAtRest()
    useNostrStore.setState({ contacts: [] })
    let unlocked = false
    render(createElement(UnlockScreen, { onUnlocked: () => { unlocked = true }, onLogout: () => {} }))
    fireEvent.change(screen.getByPlaceholderText(/passphrase/i), { target: { value: 'correct horse' } })
    fireEvent.click(screen.getByRole('button', { name: /unlock/i }))
    await waitFor(() => expect(unlocked).toBe(true), { timeout: 10_000 })
    expect(useNostrStore.getState().contacts).toEqual([contact])
  }, 20_000)
})
