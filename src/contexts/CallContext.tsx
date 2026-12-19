import {
  createContext, useCallback, useContext, useEffect, useRef, useState,
  type ReactNode,
} from 'react'
import { subscribeEvents, publishEvent } from '../lib/nostr'
import { buildPrivateSend, publishPrivateSend } from '../lib/privateSend'
import { getSetting } from '../lib/userDb'
import { useNostrStore } from '../store/nostrStore'
import { useReadRelays } from '../hooks/useRelays'
import { getSigner } from '../lib/signer'
import { fireCallNotification } from '../lib/notifications'
import { serializeCallLog, deriveCallOutcome } from '../lib/callLog'
import {
  buildCallSignalEvent, decryptCallSignal,
  getIceServers, fetchCallIceServers, mergeIceServers, CALL_SIGNAL_KIND,
  isGroupSignal, shouldReplyBusy, isStaleCallSignal,
  type CallSignal, type MediaType,
} from '../lib/webrtc'
import { EPHEMERAL_WRAP_KIND, openSignal } from '../lib/giftWrap'

export type CallState = 'idle' | 'calling' | 'incoming' | 'connected'

export interface CallPeer { pubkey: string }

interface CallContextValue {
  callState: CallState
  peer: CallPeer | null
  mediaType: MediaType
  localStream: MediaStream | null
  remoteStream: MediaStream | null
  isMuted: boolean
  isCameraOff: boolean
  isScreenSharing: boolean
  duration: number
  isRtcConnected: boolean
  iceConnFailed: boolean
  initiateCall: (peerPubkey: string, type: MediaType) => void
  acceptCall: () => void
  rejectCall: () => void
  hangup: () => void
  toggleMute: () => void
  toggleCamera: () => void
  toggleScreenShare: () => Promise<void>
  dismissIceFailure: () => void
}

const CallContext = createContext<CallContextValue | null>(null)

// eslint-disable-next-line react-refresh/only-export-components -- co-locating the consumer hook with its provider; HMR falls back to a full reload for this file
export function useCallContext() {
  const ctx = useContext(CallContext)
  if (!ctx) throw new Error('useCallContext must be within CallProvider')
  return ctx
}

export function CallProvider({ children }: { children: ReactNode }) {
  const { publicKey, signerCaps } = useNostrStore()
  const readR = useReadRelays()

  const [callState, setCallState]       = useState<CallState>('idle')
  const [peer, setPeer]                 = useState<CallPeer | null>(null)
  const [mediaType, setMediaType]       = useState<MediaType>('audio')
  const [localStream, setLocalStream]   = useState<MediaStream | null>(null)
  const [remoteStream, setRemoteStream] = useState<MediaStream | null>(null)
  const [isMuted, setIsMuted]               = useState(false)
  const [isCameraOff, setIsCameraOff]       = useState(false)
  const [isScreenSharing, setIsScreenSharing] = useState(false)
  const [duration, setDuration]             = useState(0)
  const [isRtcConnected, setIsRtcConnected] = useState(false)
  const [iceConnFailed, setIceConnFailed]   = useState(false)

  const pcRef              = useRef<RTCPeerConnection | null>(null)
  const callIdRef          = useRef('')
  const pendingCandidates  = useRef<RTCIceCandidateInit[]>([])
  const preOfferCandidates = useRef<Map<string, RTCIceCandidateInit[]>>(new Map())
  const pendingOffer       = useRef<{ sdp: string; peerPubkey: string; iceServers?: RTCIceServer[] } | null>(null)
  const localStreamRef     = useRef<MediaStream | null>(null)
  const screenStreamRef    = useRef<MediaStream | null>(null)
  const durationTimer      = useRef<ReturnType<typeof setInterval> | null>(null)
  const callStateRef       = useRef<CallState>('idle')

  // Call-log bookkeeping: only the initiating device writes history (spec:
  // one event, one writer), and only after its offer actually went out.
  const isInitiatorRef  = useRef(false)
  const offerSentRef    = useRef(false)
  const wasConnectedRef = useRef(false)
  const mediaTypeRef    = useRef<MediaType>('audio')
  const durationSecRef  = useRef(0)
  // The call's peer, mirrored from setPeer. call-answer/call-end are only
  // honoured from this pubkey, and the call-log is always addressed to it —
  // never to a signal's sender, which an observer could forge.
  const peerPubkeyRef   = useRef<string | null>(null)

  // Keep ref in sync so callbacks always see current state
  useEffect(() => { callStateRef.current = callState }, [callState])

  // Publish 1:1 call activity so the group engine can mutually exclude
  useEffect(() => {
    const { activeCallType, setActiveCallType } = useNostrStore.getState()
    if (callState !== 'idle') setActiveCallType('dm')
    else if (activeCallType === 'dm') setActiveCallType('none')
  }, [callState])

  // ── Helpers ───────────────────────────────────────────────────────────────

  const sendSignal = useCallback(async (peerPubkey: string, signal: CallSignal) => {
    if (!getSigner()) return
    const event = await buildCallSignalEvent(peerPubkey, signal)
    await publishEvent(useNostrStore.getState().writeRelays(), event)
  }, [])

  const stopLocalStream = useCallback(() => {
    localStreamRef.current?.getTracks().forEach(t => t.stop())
    localStreamRef.current = null
    setLocalStream(null)
  }, [])

  const cleanup = useCallback(() => {
    pcRef.current?.close()
    pcRef.current = null
    stopLocalStream()
    screenStreamRef.current?.getTracks().forEach(t => t.stop())
    screenStreamRef.current = null
    setRemoteStream(null)
    setIsMuted(false)
    setIsCameraOff(false)
    setIsScreenSharing(false)
    setIsRtcConnected(false)
    setDuration(0)
    callIdRef.current = ''
    pendingCandidates.current = []
    preOfferCandidates.current.clear()
    pendingOffer.current = null
    if (durationTimer.current) { clearInterval(durationTimer.current); durationTimer.current = null }
    isInitiatorRef.current  = false
    offerSentRef.current    = false
    wasConnectedRef.current = false
    durationSecRef.current  = 0
    peerPubkeyRef.current   = null
    setCallState('idle')
    setPeer(null)
  }, [stopLocalStream])

  const startDurationTimer = useCallback(() => {
    if (durationTimer.current) return
    durationTimer.current = setInterval(() => {
      durationSecRef.current += 1
      setDuration(d => d + 1)
    }, 1000)
  }, [])

  // Publish the durable history record for a call this device initiated.
  // Guarded to fire at most once per call; the callee never publishes.
  const publishCallLog = useCallback((peerPubkey: string, endReason?: string) => {
    if (!isInitiatorRef.current || !offerSentRef.current) return
    offerSentRef.current = false
    const outcome = deriveCallOutcome(wasConnectedRef.current, endReason)
    const content = serializeCallLog({
      callId: callIdRef.current,
      mediaType: mediaTypeRef.current,
      outcome,
      ...(outcome === 'completed' && { duration: durationSecRef.current }),
    })
    void (async () => {
      try {
        // buildPrivateSend targets internally (gift-wrap when possible, else
        // legacy kind-4 to the peer's read relays + our own write relays).
        const ps = await buildPrivateSend(peerPubkey, content)
        const { publicKey, addMessage, updateMessageStatus } = useNostrStore.getState()
        if (!publicKey) return
        addMessage(peerPubkey, {
          id: ps.msgId,
          pubkey: publicKey,
          content,
          createdAt: ps.createdAt,
          tags: [['p', peerPubkey]],
          kind: ps.kind,
          recipientPubkey: peerPubkey,
          decrypted: true,
          status: 'sending',
        })
        try {
          await publishPrivateSend(ps)
          updateMessageStatus(peerPubkey, ps.msgId, 'sent')
        } catch {
          // ponytail: a failed publish marks the stored row "failed" (CallRow
          // shows no status indicator and there is no retry — accepted limit).
          updateMessageStatus(peerPubkey, ps.msgId, 'failed')
        }
      } catch {
        // Build failure (signing, etc.) leaves no local record at all —
        // there is nothing to mark failed since addMessage never ran.
      }
    })()
  }, [])

  const getUserMedia = useCallback(async (type: MediaType): Promise<MediaStream> => {
    const [audioSetting, videoSetting] = await Promise.all([
      getSetting<string>('media_audio_device', ''),
      getSetting<string>('media_video_device', ''),
    ])
    const audioId = audioSetting || undefined
    const videoId = videoSetting || undefined
    return navigator.mediaDevices.getUserMedia({
      audio: audioId ? { deviceId: { ideal: audioId } } : true,
      video: type === 'video'
        ? { width: 1280, height: 720, ...(videoId ? { deviceId: { ideal: videoId } } : { facingMode: 'user' as const }) }
        : false,
    })
  }, [])

  // ── Peer connection setup ─────────────────────────────────────────────────

  const createPeerConnection = useCallback((peerPubkey: string, iceServers: RTCIceServer[]) => {
    const pc = new RTCPeerConnection({ iceServers })

    pc.onicecandidate = ({ candidate }) => {
      if (!candidate) return
      void sendSignal(peerPubkey, {
        type: 'ice-candidate',
        callId: callIdRef.current,
        candidate: candidate.toJSON(),
      })
    }

    pc.ontrack = ({ streams }) => {
      if (streams[0]) setRemoteStream(streams[0])
    }

    pc.onconnectionstatechange = () => {
      if (pc.connectionState === 'connected') {
        wasConnectedRef.current = true
        setIsRtcConnected(true)
        setIceConnFailed(false)
        startDurationTimer()
      }
      if (pc.connectionState === 'disconnected' || pc.connectionState === 'failed') {
        publishCallLog(peerPubkey)
        cleanup()
      }
    }

    pc.oniceconnectionstatechange = () => {
      if (pc.iceConnectionState === 'failed') {
        setIceConnFailed(true)
      }
    }

    pcRef.current = pc
    return pc
  }, [sendSignal, startDurationTimer, cleanup, publishCallLog])

  const flushPendingCandidates = useCallback(async () => {
    const pc = pcRef.current
    if (!pc || !pc.remoteDescription) return
    for (const c of pendingCandidates.current) {
      await pc.addIceCandidate(new RTCIceCandidate(c)).catch(() => {})
    }
    pendingCandidates.current = []
  }, [])

  // ── Public actions ────────────────────────────────────────────────────────

  const initiateCall = useCallback(async (peerPubkey: string, type: MediaType) => {
    if (callStateRef.current !== 'idle') return
    // Defense-in-depth: never start a 1:1 call while a group call is active,
    // even if callStateRef somehow lagged behind the group-call flag.
    if (useNostrStore.getState().activeCallType === 'group') return
    if (!getSigner()?.caps.nip04) return
    // Random id: a timestamp-derived callId is guessable from the offer's
    // public created_at, letting an observer forge matching call-end signals.
    const callId = crypto.randomUUID()
    callIdRef.current = callId
    isInitiatorRef.current  = true
    offerSentRef.current    = false
    wasConnectedRef.current = false
    mediaTypeRef.current    = type
    durationSecRef.current  = 0
    peerPubkeyRef.current   = peerPubkey
    setIceConnFailed(false)
    setMediaType(type)
    setPeer({ pubkey: peerPubkey })
    setCallState('calling')

    // If cleanup ran during any await below (user hung up, possibly started a
    // new call), this continuation is stale: it must not touch refs or state,
    // or it could ring the old peer and enable a phantom call-log.
    const stale = () => callIdRef.current !== callId

    try {
      const iceServers = await fetchCallIceServers()
      if (stale()) return
      const stream = await getUserMedia(type)
      if (stale()) {
        stream.getTracks().forEach(t => t.stop())
        return
      }
      localStreamRef.current = stream
      setLocalStream(stream)

      const pc = createPeerConnection(peerPubkey, iceServers)
      stream.getTracks().forEach(t => pc.addTrack(t, stream))

      const offer = await pc.createOffer()
      if (stale()) return
      await pc.setLocalDescription(offer)
      if (stale()) return

      await sendSignal(peerPubkey, {
        type: 'call-offer',
        callId,
        mediaType: type,
        sdp: offer.sdp,
        iceServers,
      })
      if (stale()) return
      offerSentRef.current = true
    } catch {
      if (!stale()) cleanup()
    }
  }, [getUserMedia, createPeerConnection, sendSignal, cleanup])

  const acceptCall = useCallback(async () => {
    const offer = pendingOffer.current
    if (!offer || callStateRef.current !== 'incoming') return
    const { sdp, peerPubkey } = offer
    setCallState('connected')

    try {
      const type = mediaType
      const iceServers = mergeIceServers(await getIceServers(), offer.iceServers ?? [])
      const stream = await getUserMedia(type)
      localStreamRef.current = stream
      setLocalStream(stream)

      const pc = createPeerConnection(peerPubkey, iceServers)
      stream.getTracks().forEach(t => pc.addTrack(t, stream))

      await pc.setRemoteDescription({ type: 'offer', sdp })
      await flushPendingCandidates()

      const answer = await pc.createAnswer()
      await pc.setLocalDescription(answer)

      await sendSignal(peerPubkey, {
        type: 'call-answer',
        callId: callIdRef.current,
        sdp: answer.sdp,
      })
    } catch {
      cleanup()
    }
  }, [mediaType, getUserMedia, createPeerConnection, flushPendingCandidates, sendSignal, cleanup])

  const rejectCall = useCallback(() => {
    const offer = pendingOffer.current
    if (offer) {
      void sendSignal(offer.peerPubkey, {
        type: 'call-end',
        callId: callIdRef.current,
        reason: 'rejected',
      })
    }
    cleanup()
  }, [sendSignal, cleanup])

  const hangup = useCallback(() => {
    if (peer) {
      void sendSignal(peer.pubkey, {
        type: 'call-end',
        callId: callIdRef.current,
        reason: 'ended',
      })
      publishCallLog(peer.pubkey)
    }
    cleanup()
  }, [peer, sendSignal, publishCallLog, cleanup])

  const toggleMute = useCallback(() => {
    const stream = localStreamRef.current
    if (!stream) return
    stream.getAudioTracks().forEach(t => { t.enabled = !t.enabled })
    setIsMuted(m => !m)
  }, [])

  const toggleCamera = useCallback(() => {
    const stream = localStreamRef.current
    if (!stream) return
    stream.getVideoTracks().forEach(t => { t.enabled = !t.enabled })
    setIsCameraOff(v => !v)
  }, [])

  const revertToCamera = useCallback(() => {
    screenStreamRef.current?.getTracks().forEach(t => t.stop())
    screenStreamRef.current = null
    setIsScreenSharing(false)
    const cameraTrack = localStreamRef.current?.getVideoTracks()[0]
    const sender = pcRef.current?.getSenders().find(s => s.track?.kind === 'video')
    if (sender && cameraTrack) void sender.replaceTrack(cameraTrack)
  }, [])

  const toggleScreenShare = useCallback(async () => {
    const pc = pcRef.current
    if (!pc || !isRtcConnected) return

    if (isScreenSharing) {
      revertToCamera()
      return
    }

    try {
      const screenStream = await navigator.mediaDevices.getDisplayMedia({ video: true, audio: false })
      screenStreamRef.current = screenStream
      const screenTrack = screenStream.getVideoTracks()[0]

      const sender = pc.getSenders().find(s => s.track?.kind === 'video')
      if (!sender) { screenStream.getTracks().forEach(t => t.stop()); return }

      await sender.replaceTrack(screenTrack)
      setIsScreenSharing(true)

      // Auto-revert when the OS "Stop sharing" button is clicked
      screenTrack.onended = revertToCamera
    } catch {
      // User cancelled the picker or permission denied — no-op
    }
  }, [isRtcConnected, isScreenSharing, revertToCamera])

  // ── Incoming signal handler ───────────────────────────────────────────────

  const handleSignal = useCallback(async (senderPubkey: string, signal: CallSignal) => {
    if (!getSigner()) return
    if (isGroupSignal(signal)) return  // group engine owns these

    if (signal.type === 'call-offer') {
      // Only accepted contacts ring. A blocked caller or a stranger neither
      // rings nor learns we're busy; the caller's own missed-call log still
      // arrives as a DM, so a stranger's call lands in message requests.
      const { blockedPubkeys, contacts } = useNostrStore.getState()
      if (blockedPubkeys.includes(senderPubkey)) return
      if (!contacts.some(c => c.pubkey === senderPubkey && !c.pending)) return
      if (shouldReplyBusy(callStateRef.current === 'idle', useNostrStore.getState().activeCallType)) {
        await sendSignal(senderPubkey, { type: 'call-end', callId: signal.callId, reason: 'busy' })
        return
      }
      if (typeof signal.sdp !== 'string') return
      callIdRef.current = signal.callId
      isInitiatorRef.current = false
      setIceConnFailed(false)
      // Recover ICE candidates that arrived before this offer (relay ordering not guaranteed)
      const preOffer = preOfferCandidates.current.get(signal.callId) ?? []
      preOfferCandidates.current.delete(signal.callId)
      pendingCandidates.current.push(...preOffer)
      pendingOffer.current = { sdp: signal.sdp, peerPubkey: senderPubkey, iceServers: signal.iceServers }
      setMediaType(signal.mediaType ?? 'audio')
      peerPubkeyRef.current = senderPubkey
      setPeer({ pubkey: senderPubkey })
      setCallState('incoming')
      return
    }

    // Ice candidates may arrive before the offer when relays reorder events;
    // buffer them by callId so they can be flushed when the offer is processed.
    if (signal.type === 'ice-candidate' && signal.candidate && !callIdRef.current) {
      const bucket = preOfferCandidates.current.get(signal.callId) ?? []
      bucket.push(signal.candidate)
      preOfferCandidates.current.set(signal.callId, bucket)
      return
    }

    if (signal.callId !== callIdRef.current) return

    // Only the call's peer may answer or end it — a matching callId alone is
    // not proof of identity (relay observers see who we signalled).
    if ((signal.type === 'call-answer' || signal.type === 'call-end') &&
        senderPubkey !== peerPubkeyRef.current) return

    if (signal.type === 'call-answer') {
      const pc = pcRef.current
      if (!pc || typeof signal.sdp !== 'string') return
      await pc.setRemoteDescription({ type: 'answer', sdp: signal.sdp })
      await flushPendingCandidates()
      setCallState('connected')
      return
    }

    if (signal.type === 'ice-candidate' && signal.candidate) {
      const pc = pcRef.current
      if (pc?.remoteDescription) {
        await pc.addIceCandidate(new RTCIceCandidate(signal.candidate)).catch(() => {})
      } else {
        pendingCandidates.current.push(signal.candidate)
      }
      return
    }

    if (signal.type === 'call-end') {
      if (peerPubkeyRef.current) publishCallLog(peerPubkeyRef.current, signal.reason)
      cleanup()
    }
  }, [sendSignal, flushPendingCandidates, cleanup, publishCallLog])

  // ── Nostr subscription for call signals ──────────────────────────────────

  useEffect(() => {
    if (!publicKey || !getSigner()) return
    const sub = subscribeEvents(
      readR,
      { kinds: [CALL_SIGNAL_KIND, EPHEMERAL_WRAP_KIND], '#p': [publicKey] } as Parameters<typeof subscribeEvents>[1],
      async (raw) => {
        const event = await openSignal(raw)
        if (!event || event.kind !== CALL_SIGNAL_KIND || isStaleCallSignal(event.created_at)) return
        const signal = await decryptCallSignal(event.pubkey, event.content)
        if (signal) await handleSignal(event.pubkey, signal)
      },
    )
    return () => sub.close()
    // signerCaps: restored sessions install the signer after rehydration; the
    // fresh caps object re-runs this effect so the call sub starts reliably.
  }, [publicKey, readR, handleSignal, signerCaps])

  // Ringtone + browser banner while the incoming call modal is showing
  const peerPubkey = peer?.pubkey
  useEffect(() => {
    if (callState !== 'incoming' || !peerPubkey) return
    return fireCallNotification(peerPubkey)
  }, [callState, peerPubkey])

  // Cleanup on unmount
  useEffect(() => () => { cleanup() }, [cleanup])

  const dismissIceFailure = useCallback(() => setIceConnFailed(false), [])

  return (
    <CallContext.Provider value={{
      callState, peer, mediaType,
      localStream, remoteStream,
      isMuted, isCameraOff, isScreenSharing, duration, isRtcConnected,
      iceConnFailed, dismissIceFailure,
      initiateCall, acceptCall, rejectCall, hangup,
      toggleMute, toggleCamera, toggleScreenShare,
    }}>
      {children}
    </CallContext.Provider>
  )
}
