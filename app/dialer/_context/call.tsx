'use client'

import { createContext, useCallback, useContext, useEffect, useRef, useState } from 'react'
import type { CallState, Lead } from '../_types'

/* What a page knows about a dial that the context does not. `numberPool`
   names a reserved set of caller IDs — the Today's Leads board has its own
   and must never dial from the shared rotation. */
export interface CallMeta {
  firm?:       string
  campaign?:   string
  campaignId?: string
  queueId?:    string
  numberPool?: string
  stageName?:  string
  /** Where "Return to call" should take the rep back to. Without this,
      the call bar always pointed at /dialer/agent regardless of which
      page actually placed the call — a rep who dialled from Today's
      Leads, wandered off, and came back landed on the agent page with no
      way back to that board's own wrap-up panel or its auto-advance
      loop, which is not where the call started. */
  returnTo?:   string
}

interface CallContextValue {
  deviceReady:    boolean
  deviceError:    string | null
  callState:      CallState
  currentLead:    Lead | null
  callDuration:   number
  muted:          boolean
  callerIdUsed:   string | null
  customerCallSid: string | null
  returnPath:     string | null
  identity:       string
  setIdentity:    (id: string) => void
  placeCall:      (lead: Lead, meta?: CallMeta) => Promise<void>
  callAll:        () => Promise<{ burstId: string } | null>
  rejoin:         (confName: string) => Promise<boolean>
  answerInbound:  (confName: string, lead: Lead) => Promise<void>
  joinConference: (confName: string, mode: 'listen' | 'whisper' | 'barge', coachSid?: string) => Promise<void>
  hangUp:         () => void
  toggleMute:     () => void
  sendDtmf:       (key: string) => void
  setCurrentLead: React.Dispatch<React.SetStateAction<Lead | null>>
  setCallState:   React.Dispatch<React.SetStateAction<CallState>>
}

const CallContext = createContext<CallContextValue | null>(null)

export function CallProvider({ children }: { children: React.ReactNode }) {
  const [deviceReady,  setDeviceReady]  = useState(false)
  const [deviceError,  setDeviceError]  = useState<string | null>(null)
  const [callState,    setCallState]    = useState<CallState>('idle')
  const [currentLead,  setCurrentLead]  = useState<Lead | null>(null)
  const [callDuration, setCallDuration] = useState(0)
  const [muted,        setMuted]        = useState(false)
  const [callerIdUsed,   setCallerIdUsed]   = useState<string | null>(null)
  const [customerCallSid, setCustomerCallSid] = useState<string | null>(null)
  const [returnPath,   setReturnPath]   = useState<string | null>(null)
  const [identity,     setIdentity_]    = useState('agent')
  function setIdentity(id: string) { setIdentity_(id); identityRef.current = id }

  const deviceRef    = useRef<any>(null)
  const callRef      = useRef<any>(null)
  const timerRef     = useRef<ReturnType<typeof setInterval> | null>(null)
  const initStarted  = useRef(false)
  const identityRef  = useRef(identity)
  const currentLeadRef = useRef<Lead | null>(null)
  useEffect(() => { currentLeadRef.current = currentLead }, [currentLead])

  useEffect(() => {
    if (initStarted.current) return
    initStarted.current = true

    async function initDevice() {
      const { Device } = await import('@twilio/voice-sdk')
      const res  = await fetch(`/api/dialer/token?identity=${encodeURIComponent(identity)}`)
      const data = await res.json()
      if (!data.token) { setDeviceError('Failed to get access token'); return }

      const device = new Device(data.token, {
        logLevel: 5,
        codecPreferences: ['opus', 'pcmu'] as any,
        allowIncomingWhileBusy: true,
      })

      device.on('registered',   () => setDeviceReady(true))
      device.on('unregistered', () => setDeviceReady(false))
      device.on('error', (err: any) => {
        if (err?.code === 31005) return
        setDeviceError(err?.message ?? String(err))
      })
      // Inbound calls are handled via conference (rep joins with device.connect).
      // Reject any unexpected direct incoming calls.
      device.on('incoming', (call: any) => {
        call.reject()
      })

      await device.register()
      deviceRef.current = device

      // Pre-select the default mic so the Twilio SDK holds an audio stream.
      // This prevents PermissionDeniedError on auto-dial calls (no user gesture).
      try {
        const devices = await navigator.mediaDevices.enumerateDevices()
        const mic = devices.find(d => d.kind === 'audioinput')
        if (mic?.deviceId && device.audio) {
          await (device.audio as any).setInputDevice(mic.deviceId)
        }
      } catch { /* non-fatal — manual calls still work via user gesture */ }
    }

    initDevice().catch(err => setDeviceError(String(err)))
  }, []) // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (callState === 'connected') {
      timerRef.current = setInterval(() => setCallDuration(d => d + 1), 1000)
    } else {
      if (timerRef.current) clearInterval(timerRef.current)
      if (callState === 'idle') setCallDuration(0)
    }
    return () => { if (timerRef.current) clearInterval(timerRef.current) }
  }, [callState])

  function handleCallEnd() {
    callRef.current = null
    setMuted(false)
    /* A "call all" leg that nobody ever opened has no lead to disposition
       — going to 'wrapup' would show a disposition screen for nothing and
       strand the rep there, since the modal only renders when there is a
       lead. Read from a ref, not the closed-over `currentLead`: this
       handler is attached once when the call is set up, but a burst can
       set the lead afterward (once the rep opens a lane), well after this
       closure was created. */
    setCallState(currentLeadRef.current ? 'wrapup' : 'idle')
  }

  const placeCall = useCallback(async (lead: Lead, meta?: CallMeta) => {
    if (!deviceRef.current || !deviceReady) return
    setCurrentLead(lead)
    setCallState('ringing')
    setCallerIdUsed(null)
    setCustomerCallSid(null)
    setReturnPath(meta?.returnTo ?? '/dialer/agent')

    try {
      // Create conference and dial customer
      const res = await fetch('/api/dialer/call/start', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          phone:       lead.phone,
          contactId:   lead.contactId,
          contactName: lead.name,
          identity,
          firm:        meta?.firm,
          campaign:    meta?.campaign,
          campaignId:  meta?.campaignId,
          queueId:     meta?.queueId,
          numberPool:  meta?.numberPool,
          stageName:   meta?.stageName,
        }),
      })
      if (!res.ok) {
        const text = await res.text()
        let msg = 'Failed to create conference'
        try { msg = JSON.parse(text)?.error || msg } catch {}
        throw new Error(msg)
      }
      const data = await res.json()
      if (!data.confName) throw new Error(data.error || 'Failed to create conference')
      if (data.callerIdUsed) setCallerIdUsed(data.callerIdUsed)
      if (data.customerCallSid) setCustomerCallSid(data.customerCallSid)

      // Rep joins the conference
      const call = await deviceRef.current.connect({
        params: { ConferenceName: data.confName, Mode: 'rep' },
      })
      callRef.current = call
      call.on('ringing',    () => setCallState('ringing'))
      call.on('accept',     () => setCallState('connected'))
      call.on('disconnect', handleCallEnd)
      call.on('cancel',     handleCallEnd)
      call.on('error',      (err: any) => { setDeviceError(err.message); handleCallEnd() })
    } catch (err) {
      setDeviceError(String(err))
      setCallState('idle')
      setCurrentLead(null)
    }
  }, [deviceReady, identity]) // eslint-disable-line react-hooks/exhaustive-deps

  /* Dial up to 5 leads from the rep's buffer at once; the first human to
     answer is bridged in. The rep has to be parked in a conference before
     any lead is dialled — there is nowhere for a winning leg to be
     redirected to otherwise — so this creates that conference itself
     rather than requiring an existing call, unlike burst/start's own
     guard which still applies to anyone hitting that route directly. */
  const callAll = useCallback(async (): Promise<{ burstId: string } | null> => {
    if (!deviceRef.current || !deviceReady) return null
    setCurrentLead(null)
    setCallState('ringing')
    setCallerIdUsed(null)
    setCustomerCallSid(null)
    setReturnPath('/dialer/agent')

    try {
      const parkRes = await fetch('/api/dialer/call/park', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ identity }),
      })
      const parkData = await parkRes.json()
      if (!parkRes.ok || !parkData.confName) throw new Error(parkData.error || 'Could not open a line')

      const call = await deviceRef.current.connect({
        params: { ConferenceName: parkData.confName, Mode: 'rep' },
      })
      callRef.current = call
      call.on('ringing',    () => setCallState('ringing'))
      call.on('accept',     () => setCallState('connected'))
      call.on('disconnect', handleCallEnd)
      call.on('cancel',     handleCallEnd)
      call.on('error',      (err: any) => { setDeviceError(err.message); handleCallEnd() })

      const burstRes = await fetch('/api/dialer/burst/start', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ identity, lines: 5, conferenceName: parkData.confName }),
      })
      const burstData = await burstRes.json()
      if (!burstRes.ok || !burstData.burstId) throw new Error(burstData.error || 'Could not start calling')

      return { burstId: burstData.burstId }
    } catch (err) {
      setDeviceError(String(err))
      callRef.current?.disconnect()
      setCallState('idle')
      setCurrentLead(null)
      return null
    }
  }, [deviceReady, identity]) // eslint-disable-line react-hooks/exhaustive-deps

  /* Get the rep's browser leg back into a conference that already exists
     server-side — a refreshed tab, or one reopened after a crash. The
     Twilio Device and its Call object only ever lived in this component's
     refs, so a reload drops them with nothing server-side told to care:
     the conference the old leg was holding open (via endConferenceOnExit
     on the rep leg) just keeps running, or ends, independent of whether
     anyone is still looking at a screen for it. This is the one way back
     in. Returns whether it actually reconnected. */
  const rejoin = useCallback(async (confName: string): Promise<boolean> => {
    if (!deviceRef.current || !deviceReady) return false
    try {
      const call = await deviceRef.current.connect({
        params: { ConferenceName: confName, Mode: 'rep' },
      })
      callRef.current = call
      call.on('ringing',    () => setCallState('ringing'))
      call.on('accept',     () => setCallState('connected'))
      call.on('disconnect', handleCallEnd)
      call.on('cancel',     handleCallEnd)
      call.on('error',      (err: any) => { setDeviceError(err.message); handleCallEnd() })
      setCallState('connected')
      return true
    } catch (err) {
      setDeviceError(String(err))
      return false
    }
  }, [deviceReady]) // eslint-disable-line react-hooks/exhaustive-deps

  // Rep answers an inbound call by joining its conference
  const answerInbound = useCallback(async (confName: string, lead: Lead) => {
    if (!deviceRef.current || !deviceReady) {
      console.error('[call] answerInbound blocked: device not ready')
      throw new Error('Twilio device not ready — refresh the page')
    }
    setCurrentLead(lead)
    setCallState('ringing')
    try {
      const call = await deviceRef.current.connect({
        params: { ConferenceName: confName, Mode: 'rep' },
      })
      callRef.current = call
      call.on('accept',     () => setCallState('connected'))
      call.on('disconnect', handleCallEnd)
      call.on('cancel',     handleCallEnd)
      call.on('error',      (err: any) => { setDeviceError(err.message); handleCallEnd() })
      // Conference connects instantly (caller already waiting) — accept event
      // may have fired before we registered the listener above
      const status = typeof call.status === 'function' ? call.status() : (call as any)._status
      if (status === 'open' || status === 'connected') setCallState('connected')
    } catch (err) {
      setDeviceError(String(err))
      setCallState('idle')
      setCurrentLead(null)
    }
  }, [deviceReady]) // eslint-disable-line react-hooks/exhaustive-deps

  const joinConference = useCallback(async (confName: string, mode: 'listen' | 'whisper' | 'barge', coachSid?: string) => {
    if (!deviceRef.current || !deviceReady) return
    const params: Record<string, string> = { ConferenceName: confName, Mode: mode }
    if (coachSid) params.CoachSid = coachSid
    const call = await deviceRef.current.connect({ params })
    callRef.current = call
    setCallState('connected')
    call.on('disconnect', () => { callRef.current = null; setMuted(false); setCallState('idle') })
    call.on('cancel',     () => { callRef.current = null; setMuted(false); setCallState('idle') })
  }, [deviceReady]) // eslint-disable-line react-hooks/exhaustive-deps

  const hangUp = useCallback(() => {
    // Disconnect the Device leg (ends the rep's audio)
    callRef.current?.disconnect()
    // Force-kill the customer call server-side — handles the case where the rep
    // hangs up before fully joining the conference (customer would keep ringing otherwise)
    fetch('/api/dialer/call/end', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ identity: identityRef.current }),
    }).catch(() => {})
  }, [])

  const toggleMute = useCallback(() => {
    if (!callRef.current) return
    const next = !muted
    callRef.current.mute(next)
    setMuted(next)
  }, [muted])

  const sendDtmf = useCallback((key: string) => {
    callRef.current?.sendDigits(key)
  }, [])

  return (
    <CallContext.Provider value={{
      deviceReady, deviceError, callState, currentLead, callDuration, muted, callerIdUsed, customerCallSid,
      returnPath,
      identity, setIdentity, placeCall, callAll, rejoin, answerInbound, joinConference, hangUp, toggleMute, sendDtmf,
      setCurrentLead, setCallState,
    }}>
      {children}
    </CallContext.Provider>
  )
}

export function useCall() {
  const ctx = useContext(CallContext)
  if (!ctx) throw new Error('useCall must be used within CallProvider')
  return ctx
}
