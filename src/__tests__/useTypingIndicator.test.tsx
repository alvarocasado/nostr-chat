import { it, expect, vi, beforeEach, afterEach } from 'vitest'
import { renderHook, act, waitFor } from '@testing-library/react'

const publishEvent = vi.fn(async (..._args: unknown[]) => {})
const subscribeEvents = vi.fn(() => ({ close: vi.fn() }))
vi.mock('../lib/nostr', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../lib/nostr')>()
  return {
    ...actual,
    publishEvent: (...a: unknown[]) => publishEvent(...(a as [])),
    subscribeEvents: (...a: unknown[]) => subscribeEvents(...(a as [])),
  }
})

import { useTypingIndicator } from '../hooks/useTypingIndicator'
import { useNostrStore } from '../store/nostrStore'
import { installTestSigner } from '../test/signer'
import { clearSigner, getSigner } from '../lib/signer'
import { generateKeys } from '../lib/nostr'

const PEER = generateKeys().pk

beforeEach(() => {
  vi.clearAllMocks()
  installTestSigner()
  useNostrStore.setState({ publicKey: getSigner()!.pubkey, relays: ['wss://test.example'], relayModes: {}, typingIndicatorsEnabled: false })
})
afterEach(() => clearSigner())

it('off (the default): neither listens nor sends', () => {
  const { result } = renderHook(() => useTypingIndicator('dm', PEER, PEER))
  act(() => result.current.notifyTyping())
  expect(subscribeEvents).not.toHaveBeenCalled()
  expect(publishEvent).not.toHaveBeenCalled()
})

it('on: listens and sends', async () => {
  useNostrStore.setState({ typingIndicatorsEnabled: true })
  const { result } = renderHook(() => useTypingIndicator('dm', PEER, PEER))
  act(() => result.current.notifyTyping())
  expect(subscribeEvents).toHaveBeenCalledTimes(1)
  await waitFor(() => expect(publishEvent).toHaveBeenCalledTimes(1))
})
