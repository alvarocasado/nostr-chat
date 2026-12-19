import { useState, useEffect, useCallback, lazy, Suspense } from 'react'
import { X } from 'lucide-react'
import { useNostrStore } from './store/nostrStore'
import { LoginScreen } from './components/Auth/LoginScreen'
import { useAutoLock } from './hooks/useAutoLock'
import { UnlockScreen } from './components/Auth/UnlockScreen'
import { Sidebar } from './components/Chat/Sidebar'
import { MessageThread } from './components/Chat/MessageThread'
import { UpdatePrompt } from './components/UpdatePrompt'
import { CallProvider, useCallContext } from './contexts/CallContext'
import { GroupCallProvider } from './contexts/GroupCallContext'
import { IncomingCall } from './components/Call/IncomingCall'
import { CallOverlay } from './components/Call/CallOverlay'
import { GroupCallOverlay } from './components/Call/GroupCallOverlay'
import { ProfileCard } from './components/Chat/ProfileCard'
import { getActivePubkey, getAuthMethod, openUserDb, evictOldMessages, confirmLogout } from './lib/userDb'
import { lockAtRest } from './lib/atRest'
import { loadLocalKey, keyProtection, loadBunkerSession } from './lib/keyStore'
import { LocalSigner, Nip07Signer, setSigner, getSigner } from './lib/signer'
import { encodeNsec } from './lib/nostr'
import { hasNip07 } from './lib/nip07'
import { migratePlaintextKeyIfNeeded } from './lib/migrate'
import { useGlobalInbox } from './hooks/useNostrSubscriptions'
import { ReconnectScreen } from './components/Auth/ReconnectScreen'

// Loaded on first use: Settings pulls in the QR generator and the contact
// modal pulls in the QR scanner, neither needed to show the chat.
const SettingsScreen = lazy(() => import('./components/Settings/SettingsScreen').then(m => ({ default: m.SettingsScreen })))
const AddChannelModal = lazy(() => import('./components/Chat/AddChannelModal').then(m => ({ default: m.AddChannelModal })))
const AddContactModal = lazy(() => import('./components/Chat/AddContactModal').then(m => ({ default: m.AddContactModal })))
const AddGroupModal = lazy(() => import('./components/Chat/AddGroupModal').then(m => ({ default: m.AddGroupModal })))

function IceFailureBanner({ onOpenSettings }: { onOpenSettings: () => void }) {
  const { iceConnFailed, dismissIceFailure } = useCallContext()
  if (!iceConnFailed) return null
  return (
    <div className="fixed bottom-4 left-1/2 -translate-x-1/2 z-[70] max-w-lg w-[calc(100%-2rem)] bg-gray-900 border border-amber-500/40 rounded-2xl px-4 py-3 shadow-2xl flex items-start gap-3">
      <span className="text-amber-400 flex-shrink-0 text-base leading-5">⚠️</span>
      <p className="flex-1 text-sm text-white min-w-0">
        Call connection failed. If this keeps happening, try configuring a relay server in{' '}
        <button
          onClick={() => { dismissIceFailure(); onOpenSettings() }}
          className="text-purple-400 hover:text-purple-300 underline underline-offset-2"
        >
          Settings → Calls
        </button>
        .
      </p>
      <button
        onClick={dismissIceFailure}
        className="text-gray-500 hover:text-white transition-colors flex-shrink-0"
        aria-label="Dismiss"
      >
        <X size={16} />
      </button>
    </div>
  )
}

function consumeContactParam(): string | null {
  const params = new URLSearchParams(window.location.search)
  const npub = params.get('contact')
  if (npub) {
    params.delete('contact')
    const newSearch = params.toString()
    const newUrl = window.location.pathname + (newSearch ? `?${newSearch}` : '')
    history.replaceState(null, '', newUrl)
  }
  return npub
}

function App() {
  const [isHydrating, setIsHydrating] = useState(true)
  const [locked, setLocked] = useState(false)
  const [needsReconnect, setNeedsReconnect] = useState(false)
  const [contactLinkNpub, setContactLinkNpub] = useState<string | null>(null)

  const {
    publicKey,
    activeSettingsTab, setActiveSettingsTab,
    showAddChannel, setShowAddChannel,
    showAddContact, setShowAddContact,
    showAddGroup, setShowAddGroup,
  } = useNostrStore()

  useGlobalInbox()
  useAutoLock(!!publicKey && !locked && !isHydrating)

  const openCallSettings = useCallback(() => {
    setActiveSettingsTab('calls')
  }, [setActiveSettingsTab])

  useEffect(() => {
    const npub = consumeContactParam()
    if (npub) setContactLinkNpub(npub)
  }, [])

  // Disappearing messages: drop expired ones from screen and disk while open.
  useEffect(() => {
    if (!publicKey || locked || isHydrating) return
    const sweep = () => useNostrStore.getState().sweepExpired()
    sweep()
    const id = setInterval(sweep, 30_000)
    return () => clearInterval(id)
  }, [publicKey, locked, isHydrating])

  async function acquireBunkerSigner() {
    try {
      const session = await loadBunkerSession()
      if (!session) throw new Error('No bunker session')
      const { restoreBunker } = await import('./lib/bunker')
      setSigner(await restoreBunker(session))
      useNostrStore.getState().setSignerCaps(getSigner()!.caps)
      setNeedsReconnect(false)
    } catch {
      setNeedsReconnect(true)
    }
  }

  async function acquireNip07Signer() {
    if (hasNip07()) {
      try {
        setSigner(await Nip07Signer.create())
        useNostrStore.getState().setSignerCaps(getSigner()!.caps)
        setNeedsReconnect(false)
      } catch {
        setNeedsReconnect(true)
      }
    } else {
      setNeedsReconnect(true)
    }
  }

  // Bootstrap: open the previously active user's DB and rehydrate Zustand.
  useEffect(() => {
    async function bootstrap() {
      const pubkey = getActivePubkey()
      const method = getAuthMethod()
      if (pubkey) {
        openUserDb(pubkey)
        await evictOldMessages()
        await migratePlaintextKeyIfNeeded(pubkey)
        const protection = method === 'local' || method === null ? await keyProtection() : null
        // Passphrase mode keeps history sealed; the unlock screen rehydrates.
        if (protection === 'passphrase') lockAtRest()
        else await useNostrStore.persist.rehydrate()
        if (method === 'local' || method === null) {
          if (protection === 'device') {
            const sk = await loadLocalKey()
            if (sk) {
              setSigner(new LocalSigner(sk))
              useNostrStore.getState().setSignerCaps(getSigner()!.caps)
              useNostrStore.setState({ nsec: encodeNsec(sk) })
            }
          }
          if (protection === 'passphrase') {
            setLocked(true)
          }
        }
        if (method === 'nip07') {
          await acquireNip07Signer()
        }
        if (method === 'nip46') {
          await acquireBunkerSigner()
        }
      }
      setIsHydrating(false)
    }
    bootstrap()
  }, [])

  if (isHydrating) {
    return (
      <div className="min-h-screen bg-gray-950 flex items-center justify-center">
        <div className="w-8 h-8 border-2 border-purple-500 border-t-transparent rounded-full animate-spin" />
      </div>
    )
  }

  if (locked) {
    return <UnlockScreen onUnlocked={() => setLocked(false)} onLogout={() => { if (!confirmLogout()) return; void useNostrStore.getState().logout(); setLocked(false) }} />
  }

  if (needsReconnect) {
    return (
      <ReconnectScreen
        method={getAuthMethod() === 'nip46' ? 'nip46' : 'nip07'}
        onRetry={() => getAuthMethod() === 'nip46' ? acquireBunkerSigner() : acquireNip07Signer()}
        onLogout={() => { if (!confirmLogout()) return; void useNostrStore.getState().logout(); setNeedsReconnect(false) }}
      />
    )
  }

  if (!publicKey) {
    return (
      <>
        <LoginScreen />
        <UpdatePrompt />
      </>
    )
  }

  return (
    <CallProvider>
      <GroupCallProvider>
        <div className="flex h-full w-full bg-gray-950 overflow-hidden pb-16 md:pb-0">
          <Sidebar />
          <Suspense fallback={null}>
          {activeSettingsTab ? <SettingsScreen /> : <MessageThread />}

          {showAddChannel && (
            <AddChannelModal onClose={() => setShowAddChannel(false)} />
          )}
          {(showAddContact || contactLinkNpub) && (
            <AddContactModal
              initialNpub={contactLinkNpub ?? undefined}
              onClose={() => { setShowAddContact(false); setContactLinkNpub(null) }}
            />
          )}
          {showAddGroup && (
            <AddGroupModal onClose={() => setShowAddGroup(false)} />
          )}
          </Suspense>
          <UpdatePrompt />
        </div>

        <IncomingCall />
        <CallOverlay />
        <GroupCallOverlay />
        <ProfileCard />
        <IceFailureBanner onOpenSettings={openCallSettings} />
      </GroupCallProvider>
    </CallProvider>
  )
}

export default App
