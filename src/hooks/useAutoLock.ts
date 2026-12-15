import { useEffect } from 'react'
import { useNostrStore } from '../store/nostrStore'
import { keyProtection } from '../lib/keyStore'

const ACTIVITY_EVENTS = ['pointerdown', 'keydown', 'touchstart', 'wheel'] as const
const CHECK_EVERY_MS = 30_000

/** Reloading is the lock: on start, passphrase mode keeps the key and the
 *  history sealed until the passphrase is entered, and a reload drops every
 *  decrypted message and the key from memory. */
function reloadToLock(): void {
  window.location.reload()
}

/**
 * Passphrase mode only: lock after `autoLockMinutes` without a tap, key or
 * scroll. Time with the app hidden counts as idle, so it also locks a phone
 * left in a pocket. Never during a call.
 */
export function useAutoLock(active: boolean, lock: () => void = reloadToLock): void {
  const minutes = useNostrStore(s => s.autoLockMinutes)

  useEffect(() => {
    if (!active || !(minutes > 0)) return
    let last = Date.now()
    let checking = false
    let done = false
    const touch = () => { last = Date.now() }

    const check = async () => {
      if (done || checking || Date.now() - last < minutes * 60_000) return
      if (useNostrStore.getState().activeCallType !== 'none') return
      checking = true
      try {
        if (await keyProtection() === 'passphrase') { done = true; lock() }
      } finally {
        checking = false
      }
    }
    const onVisibility = () => {
      if (document.visibilityState === 'visible') void check().then(touch)
    }

    for (const e of ACTIVITY_EVENTS) window.addEventListener(e, touch, { passive: true })
    document.addEventListener('visibilitychange', onVisibility)
    const timer = setInterval(() => { void check() }, CHECK_EVERY_MS)
    return () => {
      for (const e of ACTIVITY_EVENTS) window.removeEventListener(e, touch)
      document.removeEventListener('visibilitychange', onVisibility)
      clearInterval(timer)
    }
  }, [active, minutes, lock])
}
