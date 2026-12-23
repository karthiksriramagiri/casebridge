'use client'

import { useCallback, useEffect, useRef, useState } from 'react'

/* Up to 5 calls at once, and what each one is doing.

   Started elsewhere — the "Call all at once" button in the rep's queue —
   this panel only ever displays what is already running; it has no Start
   control of its own; it polls by identity and picks up whatever the most
   recent call-all put in the database.

   A lane that answers does not get bridged on its own any more — AMD
   screens out voicemail automatically, but a human waits on hold until the
   rep clicks Open on that specific lane. That is the one action this panel
   can take that matters: every other outcome here is just information,
   this one decides which conversation the rep is about to have.

   `active` is the actual call state from the rest of the page, not
   anything this panel can infer on its own: a leg marked `bridged` stays
   bridged forever as a historical fact even long after the rep hangs up
   and dispositions it, because nothing re-polls a leg that is no longer
   ringing or waiting. Without `active`, this panel would keep reporting
   "Connected · Jasmyn Brown" as a present-tense claim minutes after that
   call genuinely ended — which is exactly what looked broken. */

export interface BurstLeg {
  id:           string
  call_sid:     string | null
  contact_name: string | null
  phone:        string | null
  firm:         string | null
  contact_id?:  string | null
  attempt_id?:  string | null
  answered_by:  string | null
  outcome:      string
  created_at?:  string | null
  answered_at?: string | null
}

export interface Burst {
  id:              string
  rep_identity:    string
  winner_call_sid: string | null
  status:          string
}

export interface OpenedLead {
  contactId: string | null
  name:      string | null
  phone:     string | null
  firm:      string | null
  attemptId: string | null
  callSid:   string | null
}

/* A dot and a word, not a pill per row. Five pills stacked in a 288px
   column is a column of pills; the eye wants one moving thing and a label
   it can skim. */
const OUTCOME: Record<string, { label: string; dot: string; row?: string }> = {
  pending:   { label: 'Ringing',            dot: 'bg-muted-foreground/50' },
  answered:  { label: 'Answered — waiting', dot: 'bg-warning',     row: 'bg-warning/10' },
  bridged:   { label: 'Connected',          dot: 'bg-success',     row: 'bg-success/10' },
  overflow:  { label: 'Answered — missed',  dot: 'bg-destructive', row: 'bg-destructive/10' },
  machine:   { label: 'Voicemail',          dot: 'bg-warning' },
  no_answer: { label: 'No answer',          dot: 'bg-muted-foreground/30' },
  canceled:  { label: 'Released',           dot: 'bg-muted-foreground/30' },
  removed:   { label: 'Removed',            dot: 'bg-muted-foreground/30' },
}

const LIVE = new Set(['pending', 'answered'])

function fmtElapsed(ms: number) {
  const s = Math.max(0, Math.floor(ms / 1000))
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`
}

export function BurstPanel({ identity, active, burstId, onOpened, onExhausted }: {
  identity: string
  /** The page's real callState, collapsed to one bit: is a call-all (or a
      lane it opened) actually still in flight. Drives this panel's own
      reset — see the file note above. */
  active: boolean
  /** The specific burst to watch, once the page knows it — see the file
      note above for why this isn't guessed from identity alone. Null
      while a call-all is still being set up (park + device.connect +
      burst/start all have to complete first). */
  burstId: string | null
  /** A lane the rep opened — the agent page needs this to put the right
      lead's name, phone and disposition flow on screen. */
  onOpened?: (lead: OpenedLead) => void
  /** Every lane resolved and none of them ever got opened — nobody
      answered, or nobody got to them in time. The page uses this to hang
      up the park and move straight to the next 5. */
  onExhausted?: () => void
}) {
  const [burst, setBurst] = useState<Burst | null>(null)
  const [legs,  setLegs]  = useState<BurstLeg[]>([])
  const [err,   setErr]   = useState('')
  const [opening, setOpening] = useState<string | null>(null)
  const [now, setNow] = useState(() => Date.now())
  const timer = useRef<ReturnType<typeof setInterval> | null>(null)
  const clock = useRef<ReturnType<typeof setInterval> | null>(null)
  const exhaustedFor = useRef<string | null>(null)

  /* Always the explicit burstId prop when there is one — that is the
     whole point of passing it down instead of asking "whichever burst is
     newest for this identity", which races the new burst's own creation
     (see the prop's doc comment). Identity is only a fallback for an
     edge case where this panel is ever shown with no id handed down. */
  const poll = useCallback(async () => {
    const q = burstId ? `burstId=${burstId}` : `identity=${encodeURIComponent(identity)}`
    try {
      const res = await fetch(`/api/dialer/burst/status?${q}`)
      const d = await res.json()
      setBurst(d.burst ?? null)
      setLegs(d.legs ?? [])
    } catch { /* a dropped poll is not worth showing; the next one is 1s away */ }
  }, [identity, burstId])

  /* Polled while anything is still ringing or waiting to be opened. */
  useEffect(() => {
    const live = legs.some(l => LIVE.has(l.outcome))
    if (timer.current) { clearInterval(timer.current); timer.current = null }
    if (live) timer.current = setInterval(poll, 1000)
    return () => { if (timer.current) clearInterval(timer.current) }
  }, [legs, poll])

  // A second ticking clock just for the per-lane elapsed timers.
  useEffect(() => {
    const live = legs.some(l => LIVE.has(l.outcome))
    if (clock.current) { clearInterval(clock.current); clock.current = null }
    if (live) clock.current = setInterval(() => setNow(Date.now()), 1000)
    return () => { if (clock.current) clearInterval(clock.current) }
  }, [legs])

  /* Poll the moment there is something to poll for — a batch just started
     (burstId arrived) or we rejoined one already running (active flipped
     true with a burstId already in hand). Not gated on `active` alone:
     that flips true synchronously when the button is clicked, well before
     burstId exists, so waiting on it alone was the original race. */
  useEffect(() => { if (active && burstId) poll() }, [poll, active, burstId])

  // The real call ended (hung up, dispositioned, or never bridged at all
  // and the rep gave up) — this burst is history, not news.
  useEffect(() => {
    if (!active) { setBurst(null); setLegs([]); setErr(''); exhaustedFor.current = null }
  }, [active])

  // Nothing left ringing or waiting, and nobody ever got opened.
  useEffect(() => {
    if (!burst || legs.length === 0) return
    const stillLive = legs.some(l => LIVE.has(l.outcome))
    const everBridged = legs.some(l => l.outcome === 'bridged')
    if (!stillLive && !everBridged && exhaustedFor.current !== burst.id) {
      exhaustedFor.current = burst.id
      onExhausted?.()
    }
  }, [legs, burst, onExhausted])

  async function open(leg: BurstLeg) {
    setOpening(leg.id)
    setErr('')
    try {
      const res = await fetch('/api/dialer/burst/open-leg', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ legId: leg.id, identity }),
      })
      const d = await res.json()
      if (!res.ok) throw new Error(d.error || 'Could not open that call')
      await poll()
      onOpened?.({
        contactId: d.lead?.contactId ?? leg.contact_id ?? null,
        name:      d.lead?.name ?? leg.contact_name,
        phone:     d.lead?.phone ?? leg.phone,
        firm:      d.lead?.firm ?? leg.firm,
        attemptId: d.lead?.attemptId ?? leg.attempt_id ?? null,
        callSid:   d.lead?.callSid ?? leg.call_sid,
      })
    } catch (e) {
      setErr((e as Error).message)
    }
    setOpening(null)
  }

  async function remove(leg: BurstLeg) {
    const reason = window.prompt(`Remove ${leg.contact_name || leg.phone} from today's calling?\n\nReason (optional):`)
    if (reason === null) return                     // cancelled the dialog
    setLegs(ls => ls.map(l => l.id === leg.id ? { ...l, outcome: 'removed' } : l))
    try {
      const res = await fetch('/api/dialer/burst/remove-leg', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ legId: leg.id, identity, reason }),
      })
      if (!res.ok) throw new Error((await res.json()).error || 'Failed')
    } catch (e) {
      setLegs(ls => ls.map(l => l.id === leg.id ? { ...l, outcome: leg.outcome } : l))
      setErr((e as Error).message)
    }
  }

  const ringing   = legs.filter(l => l.outcome === 'pending').length
  const waiting   = legs.filter(l => l.outcome === 'answered')
  const connected = legs.find(l => l.outcome === 'bridged')
  const alreadyOnACall = !!connected

  if (legs.length === 0 && !err) return null

  return (
    <div className="bg-card rounded-xl border border-border overflow-hidden shadow-sm">
      <div className="flex items-center gap-2 px-3 py-2.5 border-b border-border">
        {connected ? (
          <span className="text-[11px] font-medium text-success truncate">
            Connected · {connected.contact_name || connected.phone}
          </span>
        ) : waiting.length > 0 ? (
          <span className="flex items-center gap-1.5 text-[11px] font-medium text-warning">
            <span className="w-1.5 h-1.5 rounded-full bg-warning animate-pulse" />
            {waiting.length} answered — pick one to open
          </span>
        ) : ringing > 0 ? (
          <span className="flex items-center gap-1.5 text-[11px] font-medium text-muted-foreground">
            <span className="w-1.5 h-1.5 rounded-full bg-success animate-pulse" />
            Dialled {legs.length} — {ringing} still ringing
          </span>
        ) : (
          <span className="text-[11px] font-medium text-muted-foreground">Nobody answered — moving on…</span>
        )}
      </div>

      {err && (
        <p className="px-4 py-2 text-xs text-destructive bg-destructive/10 border-b border-destructive/30">{err}</p>
      )}

      {legs.length > 0 && (
        <div className="divide-y divide-border">
          {legs.map((l, i) => {
            const o = OUTCOME[l.outcome] ?? OUTCOME.pending
            const isLive = LIVE.has(l.outcome)
            const gone = l.outcome === 'removed'
            const isAnswered = l.outcome === 'answered'
            const since = l.outcome === 'answered' ? l.answered_at : l.outcome === 'pending' ? l.created_at : null
            const elapsed = since ? fmtElapsed(now - Date.parse(since)) : null
            return (
              <div
                key={l.id}
                className={`flex items-center gap-2 px-3 py-2 ${o.row ?? ''}`}
              >
                <span className="w-3 shrink-0 text-[10px] tabular-nums text-muted-foreground/70">{i + 1}</span>

                <span className={`w-1.5 h-1.5 rounded-full shrink-0 ${o.dot}
                                  ${isLive ? 'animate-pulse' : ''}`} />

                <div className="min-w-0 flex-1">
                  <p className={`text-xs font-medium truncate ${gone ? 'line-through text-muted-foreground' : 'text-foreground'}`}>
                    {l.contact_name || l.phone || 'Unknown'}
                  </p>
                  <p className="text-[10px] text-muted-foreground truncate">
                    {[
                      o.label,
                      elapsed,
                      l.firm?.toUpperCase(),
                      /* Twilio's own words, only when they add something the
                         lane colour does not already say. */
                      l.answered_by && l.answered_by !== 'human'
                        ? l.answered_by.replace(/_/g, ' ')
                        : null,
                    ].filter(Boolean).join(' · ')}
                  </p>
                </div>

                {isAnswered && !alreadyOnACall && (
                  <button
                    onClick={() => open(l)}
                    disabled={opening === l.id}
                    className="shrink-0 rounded-md bg-success px-2 py-1 text-[11px] font-semibold text-white
                               transition-colors hover:bg-success disabled:opacity-50"
                  >
                    {opening === l.id ? 'Opening…' : 'Open'}
                  </button>
                )}
                {isAnswered && alreadyOnACall && (
                  <span className="shrink-0 text-[10px] text-muted-foreground">on hold</span>
                )}

                {!gone && l.outcome !== 'bridged' && (
                  <button
                    onClick={() => remove(l)}
                    title="Remove from today's calling"
                    aria-label={`Remove ${l.contact_name || l.phone}`}
                    className="flex h-5 w-5 shrink-0 items-center justify-center rounded-full
                               text-muted-foreground/60 hover:bg-destructive/10 hover:text-destructive transition-colors"
                  >
                    <span aria-hidden className="text-sm leading-none">×</span>
                  </button>
                )}
              </div>
            )
          })}
        </div>
      )}
    </div>
  )
}
