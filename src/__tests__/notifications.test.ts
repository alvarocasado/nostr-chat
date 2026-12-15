import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { useNostrStore } from '../store/nostrStore'
import { fireNotification, fireCallNotification } from '../lib/notifications'

const shown: { title: string; opts: NotificationOptions }[] = []

class FakeNotification {
  static permission = 'granted'
  onclick: (() => void) | null = null
  constructor(title: string, opts: NotificationOptions) { shown.push({ title, opts }) }
  close() {}
}

beforeEach(() => {
  shown.length = 0
  vi.stubGlobal('Notification', FakeNotification)
  Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true })
  const ns = useNostrStore.getState().notificationSettings
  useNostrStore.setState({ notificationSettings: { ...ns, dmSound: false, callSound: false, dndEnabled: false }, mutedChats: {}, activeChatId: null } as never)
})
afterEach(() => vi.unstubAllGlobals())

function setPreview(preview: 'full' | 'sender' | 'none' | undefined) {
  const ns = useNostrStore.getState().notificationSettings
  useNostrStore.setState({ notificationSettings: { ...ns, preview } })
}

describe('notification banner content', () => {
  it('shows sender and text by default (setting missing)', () => {
    setPreview(undefined)
    fireNotification('chat', 'dm', 'Alice', 'see you at 7', 'https://pic')
    expect(shown[0]).toMatchObject({ title: 'Alice', opts: { body: 'see you at 7', icon: 'https://pic' } })
  })

  it('shows only the sender', () => {
    setPreview('sender')
    fireNotification('chat', 'dm', 'Alice', 'see you at 7', 'https://pic')
    expect(shown[0].title).toBe('Alice')
    expect(shown[0].opts.body).toBe('New message')
  })

  it('shows neither sender, text nor picture', () => {
    setPreview('none')
    fireNotification('chat', 'dm', 'Alice', 'see you at 7', 'https://pic')
    expect(shown[0].title).toBe('Nostr Chat')
    expect(shown[0].opts.body).toBe('New message')
    expect(shown[0].opts.icon).not.toBe('https://pic')
  })

  it('hides the caller when set to show nothing', () => {
    setPreview('none')
    fireCallNotification('a'.repeat(64))()
    expect(shown[0].opts.body).toBe('Someone is calling')
  })
})
