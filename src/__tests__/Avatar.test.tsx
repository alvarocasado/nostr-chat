import { it, expect, beforeEach } from 'vitest'
import { render, screen } from '@testing-library/react'
import { Avatar } from '../components/Chat/Avatar'
import { useNostrStore } from '../store/nostrStore'

const ME = 'f'.repeat(64)
const FRIEND = 'a'.repeat(64)
const STRANGER = 'b'.repeat(64)
const PIC = 'https://pics.example/x.png'

beforeEach(() => {
  useNostrStore.setState({ publicKey: ME, linkPreviews: 'contacts', contacts: [{ pubkey: FRIEND }, { pubkey: STRANGER, pending: true }] })
})

it("loads a contact's picture", () => {
  render(<Avatar picture={PIC} name="Friend" pubkey={FRIEND} />)
  expect(screen.getByRole('img')).toHaveAttribute('src', PIC)
})

it("shows initials for a stranger's picture, so their server never sees the request", () => {
  render(<Avatar picture={PIC} name="Stranger" pubkey={STRANGER} />)
  expect(screen.queryByRole('img')).toBeNull()
  expect(screen.getByText('S')).toBeInTheDocument()
})

it("loads a stranger's picture once asked, or when previews are set to everyone", () => {
  const { unmount } = render(<Avatar picture={PIC} name="Stranger" pubkey={STRANGER} load />)
  expect(screen.getByRole('img')).toBeInTheDocument()
  unmount()
  useNostrStore.setState({ linkPreviews: 'all' })
  render(<Avatar picture={PIC} name="Stranger" pubkey={STRANGER} />)
  expect(screen.getByRole('img')).toBeInTheDocument()
})
