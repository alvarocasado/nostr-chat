// Disappearing messages (NIP-40 "expiration" tag). Pure helpers with no
// store import, so the store, inbox and history can all use them.

export const DISAPPEARING_OPTIONS: { label: string; seconds: number }[] = [
  { label: 'Off',    seconds: 0 },
  { label: '1 hour', seconds: 60 * 60 },
  { label: '1 day',  seconds: 24 * 60 * 60 },
  { label: '1 week', seconds: 7 * 24 * 60 * 60 },
]

export function nowS(): number {
  return Math.floor(Date.now() / 1000)
}

/** The expiration time on an event, or undefined when it has none or it is malformed. */
export function expirationOf(tags: string[][]): number | undefined {
  const v = tags.find(t => t[0] === 'expiration')?.[1]
  return v !== undefined && /^\d{1,12}$/.test(v) ? Number(v) : undefined
}

export function isExpired(tags: string[][], now = nowS()): boolean {
  const exp = expirationOf(tags)
  return exp !== undefined && exp <= now
}

/** Tags for a message sent in a chat with a timer; none when the timer is off. */
export function expirationTags(seconds: number | undefined, now = nowS()): string[][] {
  return seconds && seconds > 0 ? [['expiration', String(now + seconds)]] : []
}
