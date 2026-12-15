import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { renderHook } from '@testing-library/react'

const h = vi.hoisted(() => ({ protection: 'passphrase' as 'none' | 'device' | 'passphrase' }))
vi.mock('../lib/keyStore', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../lib/keyStore')>()
  return { ...actual, keyProtection: vi.fn(async () => h.protection) }
})

import { useAutoLock } from '../hooks/useAutoLock'
import { useNostrStore } from '../store/nostrStore'

const MIN = 60_000

beforeEach(() => {
  vi.useFakeTimers()
  h.protection = 'passphrase'
  useNostrStore.setState({ autoLockMinutes: 15, activeCallType: 'none' })
})
afterEach(() => vi.useRealTimers())

describe('useAutoLock', () => {
  it('locks after the idle time in passphrase mode', async () => {
    const lock = vi.fn()
    renderHook(() => useAutoLock(true, lock))
    await vi.advanceTimersByTimeAsync(14 * MIN)
    expect(lock).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(2 * MIN)
    expect(lock).toHaveBeenCalledTimes(1)
  })

  it('activity resets the idle clock', async () => {
    const lock = vi.fn()
    renderHook(() => useAutoLock(true, lock))
    await vi.advanceTimersByTimeAsync(10 * MIN)
    window.dispatchEvent(new Event('keydown'))
    await vi.advanceTimersByTimeAsync(10 * MIN)
    expect(lock).not.toHaveBeenCalled()
  })

  it('never locks during a call', async () => {
    const lock = vi.fn()
    useNostrStore.setState({ activeCallType: 'dm' })
    renderHook(() => useAutoLock(true, lock))
    await vi.advanceTimersByTimeAsync(60 * MIN)
    expect(lock).not.toHaveBeenCalled()
  })

  it('does nothing without a passphrase, or when set to never', async () => {
    const lock = vi.fn()
    h.protection = 'device'
    renderHook(() => useAutoLock(true, lock))
    await vi.advanceTimersByTimeAsync(60 * MIN)
    h.protection = 'passphrase'
    useNostrStore.setState({ autoLockMinutes: 0 })
    renderHook(() => useAutoLock(true, lock))
    await vi.advanceTimersByTimeAsync(60 * MIN)
    expect(lock).not.toHaveBeenCalled()
  })
})
