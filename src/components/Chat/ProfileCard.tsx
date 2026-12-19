import { useEffect, useState } from 'react'
import { X, Copy, Check, MessageCircle, BadgeCheck, ShieldAlert } from 'lucide-react'
import { nip19 } from 'nostr-tools'
import { useNostrStore } from '../../store/nostrStore'
import { Avatar } from './Avatar'
import { getDisplayName } from '../../lib/fileUtils'
import { verifyNip05 } from '../../lib/nip05'
import { shouldAutoLoadMedia } from '../../lib/linkPreview'

export function ProfileCard() {
  const {
    viewingProfilePubkey, setViewingProfilePubkey,
    profiles, contacts, publicKey, linkPreviews,
    setActiveChat, addContact,
  } = useNostrStore()
  const [pictureShownFor, setPictureShownFor] = useState<string | null>(null)
  const [copied, setCopied] = useState<string | null>(null)
  const [verified, setVerified] = useState<boolean | null>(null)
  const [nip05CheckedFor, setNip05CheckedFor] = useState<string | null>(null)

  // Same rule as the picture: checking a NIP-05 fetches from a domain the
  // profile's owner picked, so for strangers it waits for a tap.
  const autoLoads = !!viewingProfilePubkey && shouldAutoLoadMedia(
    linkPreviews, viewingProfilePubkey === publicKey, contacts.some(c => c.pubkey === viewingProfilePubkey && !c.pending),
  )
  const checkNip05 = autoLoads || nip05CheckedFor === viewingProfilePubkey

  useEffect(() => {
    setVerified(null)
    if (!viewingProfilePubkey || !checkNip05) return
    const prof = profiles[viewingProfilePubkey] ?? contacts.find(c => c.pubkey === viewingProfilePubkey)?.profile
    const nip05 = prof?.nip05
    if (!nip05) return
    let cancelled = false
    verifyNip05(viewingProfilePubkey, nip05).then(ok => { if (!cancelled) setVerified(ok) })
    return () => { cancelled = true }
  }, [viewingProfilePubkey, profiles, contacts, checkNip05])

  if (!viewingProfilePubkey) return null

  const profile = profiles[viewingProfilePubkey] ?? contacts.find(c => c.pubkey === viewingProfilePubkey)?.profile
  const name = getDisplayName(profile, viewingProfilePubkey, 16)
  const isOwnProfile = viewingProfilePubkey === publicKey
  const showPicture = pictureShownFor === viewingProfilePubkey
  const pictureAutoLoads = autoLoads

  let npub = ''
  try { npub = nip19.npubEncode(viewingProfilePubkey) } catch { /* ignore */ }

  const copy = (text: string, key: string) => {
    navigator.clipboard.writeText(text)
    setCopied(key)
    setTimeout(() => setCopied(null), 2000)
  }

  const handleSendMessage = () => {
    addContact(viewingProfilePubkey)
    setActiveChat(viewingProfilePubkey, 'dm')
    setViewingProfilePubkey(null)
  }

  return (
    <div
      className="fixed inset-0 z-[70] flex items-center justify-center bg-black/70 backdrop-blur-sm p-4"
      onClick={() => setViewingProfilePubkey(null)}
    >
      <div
        className="bg-gray-900 border border-gray-700 rounded-2xl shadow-2xl w-full max-w-sm overflow-hidden"
        onClick={e => e.stopPropagation()}
      >
        <div className="flex items-center justify-between px-5 py-4 border-b border-gray-800">
          <h2 className="text-base font-semibold text-white">Profile</h2>
          <button
            onClick={() => setViewingProfilePubkey(null)}
            className="p-1.5 text-gray-500 hover:text-white rounded-lg hover:bg-white/10 transition-colors"
          >
            <X size={16} />
          </button>
        </div>

        <div className="p-5 space-y-4">
          <div className="flex items-center gap-4">
            <Avatar picture={profile?.picture} name={name} pubkey={viewingProfilePubkey} size="lg" load={showPicture} />
            <div className="min-w-0">
              <p className="text-white font-semibold text-base truncate">{name}</p>
              {profile?.picture && !showPicture && !pictureAutoLoads && (
                <button onClick={() => setPictureShownFor(viewingProfilePubkey)} className="text-xs text-purple-400 hover:text-purple-300">
                  Show picture
                </button>
              )}
              {profile?.nip05 && (
                <p className="flex items-center gap-1 text-sm min-w-0">
                  {verified === true ? (
                    <BadgeCheck size={14} className="text-green-400 flex-shrink-0" />
                  ) : verified === false ? (
                    <ShieldAlert size={14} className="text-yellow-500 flex-shrink-0" />
                  ) : null}
                  <span className={`truncate ${verified === true ? 'text-green-400' : 'text-gray-400'}`}>
                    {profile.nip05}
                  </span>
                  {!checkNip05 && (
                    <button onClick={() => setNip05CheckedFor(viewingProfilePubkey)} className="text-xs text-purple-400 hover:text-purple-300 flex-shrink-0">
                      Check
                    </button>
                  )}
                </p>
              )}
            </div>
          </div>

          {profile?.about && (
            <p className="text-gray-400 text-sm leading-relaxed line-clamp-4">{profile.about}</p>
          )}

          <div>
            <p className="text-xs font-semibold text-gray-500 uppercase tracking-wider mb-1.5">Public Key</p>
            <div className="flex items-center gap-2 bg-gray-800 border border-gray-700 rounded-xl px-3 py-2.5">
              <span className="flex-1 text-xs font-mono text-gray-300 truncate">{npub}</span>
              <button
                onClick={() => copy(npub, 'npub')}
                className="text-gray-400 hover:text-purple-400 transition-colors flex-shrink-0"
                title="Copy public key"
              >
                {copied === 'npub' ? <Check size={14} className="text-green-400" /> : <Copy size={14} />}
              </button>
            </div>
          </div>

          {!isOwnProfile && (
            <button
              onClick={handleSendMessage}
              className="w-full flex items-center justify-center gap-2 py-3 bg-purple-600 hover:bg-purple-500 text-white font-semibold rounded-xl transition-colors"
            >
              <MessageCircle size={16} />
              Send Message
            </button>
          )}
        </div>
      </div>
    </div>
  )
}
