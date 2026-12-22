'use client'

import { useCallback, useEffect, useRef, useState } from 'react'

/* Five calls at once, and what each one is doing.

   A burst is over in about twenty seconds and every lane changes two or
   three times inside it — ringing, answered, judged, bridged or dropped.
   The rep cannot act on most of that; what they need is to see which lane
   is about to become a conversation, and to be able to pull a lead out
   before it is dialled again.

   Each lane is one lead. The colour is the outcome, not the call state,
   because "ringing" and "machine" matter to the rep in completely
   different ways and a single spinner hides that. */

export interface BurstLeg {
  id:           string
  call_sid:     string | null
  contact_name: string | null
  phone:        string | null
  firm:         string | null
  answered_by:  string | null
  outcome:      string
}

export interface Burst {
  id:              string
  rep_identity:    string
  winner_call_sid: string | null
  human_count:     number
  status:          string
}

/* A dot and a word, not a pill per row. Five pills stacked in a 288px
   column is a column of pills; the eye wants one moving thing and a label
   it can skim. */
const OUTCOME: Record<string, { label: string; dot: string; row?: string }> = {
  pending:   { label: 'Ringing',    dot: 'bg-muted-foreground/50' },
  bridged:   { label: 'Connected',  dot: 'bg-success',     row: 'bg-success/10' },
  overflow:  { label: 'Answered — no rep free', dot: 'bg-destructive', row: 'bg-destructive/10' },
  machine:   { label: 'Voicemail',  dot: 'bg-warning' },
  no_answer: { label: 'No answer',  dot: 'bg-muted-foreground/30' },
  canceled:  { label: 'Released',   dot: 'bg-muted-foreground/30' },
  removed:   { label: 'Removed',    dot: 'bg-muted-foreground/30' },
}

const LIVE = new Set(['pending'])

export function BurstPanel({ identity }: { identity: string }) {
  const [burst, setBurst] = useState<Burst | null>(null)
  const [legs,  setLegs]  = useState<BurstLeg[]>([])
  const [lines, setLines] = useState(3)
  const [busy,  setBusy]  = useState(false)
  const [err,   setErr]   = useState('')
  const timer = useRef<ReturnType<typeof setInterval> | null>(null)

  const poll = useCallback(async (burstId?: string) => {
    const q = burstId ? `burstId=${burstId}` : `identity=${encodeURIComponent(identity)}`
    try {
      const res = await fetch(`/api/dialer/burst/status?${q}`)
      const d = await res.json()
      setBurst(d.burst ?? null)
      setLegs(d.legs ?? [])
    } catch { /* a dropped poll is not worth showing; the next one is 1s away */ }
  }, [identity])

  /* Polled only while something is still undecided. A finished burst stays
     on screen — the rep wants to see what happened — but stops costing a
     request a second to say so. */
  useEffect(() => {
    const live = legs.some(l => LIVE.has(l.outcome))
    if (timer.current) { clearInterval(timer.current); timer.current = null }
    if (live) timer.current = setInterval(() => poll(burst?.id), 1000)
    return () => { if (timer.current) clearInterval(timer.current) }
  }, [legs, burst?.id, poll])

  useEffect(() => { poll() }, [poll])

  async function start() {
    setBusy(true); setErr('')
    try {
      const res = await fetch('/api/dialer/burst/start', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ identity, lines }),
      })
      const d = await res.json()
      if (!res.ok) throw new Error(d.error || 'Could not start')
      await poll(d.burstId)
    } catch (e) { setErr((e as Error).message) }
    setBusy(false)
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

  const live = legs.filter(l => LIVE.has(l.outcome)).length
  const connected = legs.find(l => l.outcome === 'bridged')

  return (
    <div className="bg-card rounded-xl border border-border overflow-hidden shadow-sm">
      {/* One line of chrome. The old header carried a sentence explaining
          what burst dialling is, which a rep reads once and then has to
          look past forever — it is in the empty state instead, where it is
          read exactly when it is useful. */}
      <div className="flex items-center gap-2 px-3 py-2.5 border-b border-border">
        <span className="text-xs font-semibold text-foreground">Burst dial</span>

        {live > 0 ? (
          <span className="flex items-center gap-1.5 text-[11px] text-muted-foreground">
            <span className="w-1.5 h-1.5 rounded-full bg-success animate-pulse" />
            {live} ringing
          </span>
        ) : connected ? (
          <span className="text-[11px] font-medium text-success truncate">
            Connected · {connected.contact_name || connected.phone}
          </span>
        ) : null}

        <div className="ml-auto flex items-center gap-1.5 shrink-0">
          {/* Labelled. Compacting the header stripped the word "lines" off
              this and left a bare number beside a Start button, which says
              nothing about what it controls. */}
          <label className="flex items-center gap-1 text-[11px] text-muted-foreground">
            <select
              value={lines}
              onChange={e => setLines(Number(e.target.value))}
              disabled={busy || live > 0}
              className="text-[11px] rounded-md border border-border bg-background px-1.5 py-1 text-foreground disabled:opacity-40"
            >
              {[2, 3, 4, 5].map(n => <option key={n} value={n}>{n}</option>)}
            </select>
            at once
          </label>
          <button
            onClick={start}
            disabled={busy || live > 0}
            className="text-[11px] font-semibold px-2.5 py-1 rounded-md bg-accent text-accent-foreground disabled:opacity-40"
          >
            {busy ? 'Dialling…' : live > 0 ? 'Running' : 'Start'}
          </button>
        </div>
      </div>

      {err && (
        <p className="px-4 py-2 text-xs text-destructive bg-destructive/10 border-b border-destructive/30">{err}</p>
      )}

      {legs.length === 0 ? (
        <p className="px-3 py-4 text-center text-[11px] leading-relaxed text-muted-foreground">
          Dials several leads at once and connects you to the first person
          who answers. Voicemails are dropped automatically.
        </p>
      ) : (
        <div className="divide-y divide-border">
          {legs.map((l, i) => {
            const o = OUTCOME[l.outcome] ?? OUTCOME.pending
            const isLive = LIVE.has(l.outcome)
            const gone = l.outcome === 'removed'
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
                      l.firm?.toUpperCase(),
                      /* Twilio's own words, only when they add something the
                         lane colour does not already say. */
                      l.answered_by && l.answered_by !== 'human'
                        ? l.answered_by.replace(/_/g, ' ')
                        : null,
                    ].filter(Boolean).join(' · ')}
                  </p>
                </div>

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
