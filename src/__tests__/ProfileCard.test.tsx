import { it, expect, beforeEach, vi } from 'vitest'
import { render, screen, fireEvent, waitFor } from '@testing-library/react'

vi.mock('../lib/nip05', () => ({ verifyNip05: vi.fn().mockResolvedValue(true) }))

import { verifyNip05 } from '../lib/nip05'
import { ProfileCard } from '../components/Chat/ProfileCard'
import { useNostrStore } from '../store/nostrStore'

const ME = 'f'.repeat(64)
const FRIEND = 'a'.repeat(64)
const STRANGER = 'b'.repeat(64)

beforeEach(() => {
  vi.mocked(verifyNip05).mockClear()
  useNostrStore.setState({
    publicKey: ME, linkPreviews: 'contacts',
    contacts: [{ pubkey: FRIEND }, { pubkey: STRANGER, pending: true }],
    profiles: {
      [FRIEND]: { pubkey: FRIEND, name: 'Friend', nip05: 'friend@friend.example' },
      [STRANGER]: { pubkey: STRANGER, name: 'Stranger', nip05: 'me@stranger.example' },
    },
  })
})

it("checks a contact's NIP-05 straight away", async () => {
  useNostrStore.setState({ viewingProfilePubkey: FRIEND })
  render(<ProfileCard />)
  await waitFor(() => expect(verifyNip05).toHaveBeenCalledWith(FRIEND, 'friend@friend.example'))
  expect(screen.queryByRole('button', { name: 'Check' })).toBeNull()
})

it("waits for a tap before checking a stranger's NIP-05, so their server never sees the request", async () => {
  useNostrStore.setState({ viewingProfilePubkey: STRANGER })
  render(<ProfileCard />)
  expect(verifyNip05).not.toHaveBeenCalled()
  fireEvent.click(screen.getByRole('button', { name: 'Check' }))
  await waitFor(() => expect(verifyNip05).toHaveBeenCalledWith(STRANGER, 'me@stranger.example'))
})
