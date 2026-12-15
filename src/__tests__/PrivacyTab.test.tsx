import { it, expect, beforeEach } from 'vitest'
import { render, screen, fireEvent } from '@testing-library/react'
import { PrivacyTab } from '../components/Settings/PrivacyTab'
import { useNostrStore } from '../store/nostrStore'

beforeEach(() => {
  useNostrStore.setState({
    readReceiptsEnabled: false,
    typingIndicatorsEnabled: false,
    linkPreviews: 'contacts',
    blockedPubkeys: [],
    profiles: {},
  })
})

it('renders the read receipts toggle off by default', () => {
  render(<PrivacyTab />)
  expect(screen.getAllByRole('switch')[0]).toHaveAttribute('aria-checked', 'false')
})

it('toggles readReceiptsEnabled in the store', () => {
  render(<PrivacyTab />)
  fireEvent.click(screen.getAllByRole('switch')[0])
  expect(useNostrStore.getState().readReceiptsEnabled).toBe(true)
})

it('typing indicators are off by default and toggle on', () => {
  render(<PrivacyTab />)
  const typing = screen.getAllByRole('switch')[1]
  expect(typing).toHaveAttribute('aria-checked', 'false')
  fireEvent.click(typing)
  expect(useNostrStore.getState().typingIndicatorsEnabled).toBe(true)
})

it('switches link previews off', () => {
  render(<PrivacyTab />)
  expect(screen.getByRole('radio', { name: 'Contacts only' })).toHaveAttribute('aria-checked', 'true')
  fireEvent.click(screen.getByRole('radio', { name: 'Off' }))
  expect(useNostrStore.getState().linkPreviews).toBe('off')
})
