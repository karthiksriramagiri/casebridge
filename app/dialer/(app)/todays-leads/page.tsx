'use client'

import { useCallback, useEffect, useRef, useState } from 'react'
import { Phone, RefreshCw, Loader2, Play, Square } from 'lucide-react'
import { useAuth } from '../../_context/auth'
import { useCall } from '../../_context/call'

/* Today's Leads.

   The day's arrivals as one shared list, oldest first, worked top-down by
   whoever is free. It is not the queue and does not pretend to be: nothing
   here is held for anybody, so the thing that makes it usable is seeing
   what the rest of the floor is on. A row someone is dialling right now
   says so and cannot be called; a row that was called an hour ago says
   that too, and can.

   Oldest first is the whole ordering. The lead at the top arrived earliest
   today and has been waiting longest, which on a fresh-lead board is the
   one closest to going cold. */

const POOL = 'todays-leads'

interface Lead {
  contactId: string
  opportunityId: string
  name: string
  phone: string
  firm: string
  lang: string
  stage: string
  createdAt: string
  liveRep: string | null
  liveSince: string | null
  lastCall: { rep: string; at: string; disposition: string | null; duration: number | null } | null
  queuedFor: string | null
}

interface Board {
  window: { offset: number; date: string; label: string }
  dedicatedNumbers: number
  counts: { total: number; onCall: number; called: number }
  leads: Lead[]
}

const FIRM_LABEL: Record<string, string> = {
  lhp: 'LHP', jm: 'J&M', blg: 'Bernard Law', dkl: 'DK Law',
}

/* Keyed lowercase; GHL returns these title-cased ("No Response"), so the
   lookup has to normalise or every pill falls through to the long name. */
const STAGE_SHORT: Record<string, string> = {
  'no response': 'NR',
  'follow up required': 'FU',
  'chase': 'Chase',
  'contract sent': 'Contract',
}

const shortStage = (s: string) => STAGE_SHORT[s.trim().toLowerCase()] ?? s

function clockTime(iso: string) {
  return new Date(iso).toLocaleTimeString('en-US', {
    timeZone: 'America/New_York', hour: 'numeric', minute: '2-digit',
  })
}

function ago(iso: string) {
  const mins = Math.floor((Date.now() - Date.parse(iso)) / 60000)
  if (mins < 1) return 'just now'
  if (mins < 60) return `${mins}m ago`
  const h = Math.floor(mins / 60)
  return h < 24 ? `${h}h ago` : `${Math.floor(h / 24)}d ago`
}

export default function TodaysLeadsPage() {
  const { name } = useAuth()
  const { placeCall, callState, deviceReady } = useCall()
  const [day, setDay] = useState(0)
  const [board, setBoard] = useState<Board | null>(null)
  const [loading, setLoading] = useState(true)
  const [err, setErr] = useState('')
  const [running, setRunning] = useState(false)
  const [note, setNote] = useState('')

  /* Refs, not state, for everything the advance loop reads.

     The loop is driven from a setTimeout fired when a call ends, which
     captures whatever the closure held when it was scheduled. The main
     dialer learned this the same way: read `running` from state there and
     a rep who pressed Stop mid-call gets one more dial anyway. */
  const runningRef = useRef(false)
  const dialedRef  = useRef<Set<string>>(new Set())
  const boardRef   = useRef<Board | null>(null)
  const prevState  = useRef<string>('idle')
  const dialAt     = useRef(0)
  const quickFails = useRef(0)

  /* A render-visible copy of what the loop has dialled. The ref is what the
     loop reads; a ref alone never re-renders, so the counter and the row
     numbering would sit frozen until the next poll happened to repaint. */
  const [dialed, setDialed] = useState<string[]>([])

  const load = useCallback(async (showSpinner = false) => {
    if (showSpinner) setLoading(true)
    try {
      const res = await fetch(`/api/dialer/todays-leads?day=${day}`)
      const d = await res.json()
      if (!res.ok) throw new Error(d.error || 'Could not load')
      setBoard(d); setErr('')
    } catch (e) {
      setErr((e as Error).message)
    }
    setLoading(false)
  }, [day])

  useEffect(() => { load(true) }, [load])
  useEffect(() => { boardRef.current = board }, [board])

  /* Polled while the tab is open. The list itself barely moves; what moves
     is who is on which row, and that is the half worth refreshing. */
  useEffect(() => {
    const t = setInterval(() => load(false), 10_000)
    return () => clearInterval(t)
  }, [load])

  /* Switching day ends the run. The list under the loop has just been
     replaced, so "the next row" no longer means what it meant a moment
     ago, and silently carrying on would dial a different day's leads. */
  useEffect(() => {
    runningRef.current = false
    setRunning(false)
    dialedRef.current = new Set()
    setDialed([])
    quickFails.current = 0
    setNote('')
  }, [day])

  const busy = callState !== 'idle'

  /* The next row worth dialling.

     Skips what this run has already dialled, and anything somebody else is
     on right now — the board is shared, so the loop has to re-read who is
     live each time rather than plan the whole list up front. */
  function nextLead(): Lead | null {
    const leads = boardRef.current?.leads ?? []
    for (const l of leads) {
      if (dialedRef.current.has(l.contactId)) continue
      if (!l.phone) continue
      if (l.liveRep) continue
      return l
    }
    return null
  }

  function stopRun(why = '') {
    runningRef.current = false
    setRunning(false)
    if (why) setNote(why)
  }

  async function advance() {
    if (!runningRef.current) return
    if (!deviceReady) return stopRun('Phone is not ready.')

    const l = nextLead()
    if (!l) return stopRun('Reached the end of the list.')

    dialedRef.current.add(l.contactId)
    setDialed([...dialedRef.current])
    setNote('')
    dialAt.current = Date.now()
    await dial(l)
  }

  function startRun() {
    if (busy) { setNote('Finish your current call first.'); return }
    /* A fresh press starts the list again. A rep who stopped halfway and
       pressed Start expects to carry on, but one who has worked the list
       and come back expects it to begin at the top — and the second is the
       common case, because the first is better served by just pressing
       Call on the row they want. */
    if (dialedRef.current.size >= (board?.leads.length ?? 0)) {
      dialedRef.current = new Set()
      setDialed([])
    }
    quickFails.current = 0
    runningRef.current = true
    setRunning(true)
    advance()
  }

  /* Advance when a call finishes.

     Watching the transition into idle rather than a disposition callback:
     this board has no disposition step, so the end of a call IS the signal.
     The delay matches the main dialer's — long enough for the rep to see
     the call close before the next one starts ringing. */
  useEffect(() => {
    const was = prevState.current
    prevState.current = callState
    if (was !== 'idle' && callState === 'idle' && runningRef.current) {
      /* A dial that fails outright still goes ringing -> idle, so without
         this the loop would read each failure as a finished call and tear
         through the whole list in a few seconds. Three dials that never
         lasted two seconds means something is wrong with dialling, not
         with the leads. */
      if (Date.now() - dialAt.current < 2000) quickFails.current += 1
      else quickFails.current = 0
      if (quickFails.current >= 3) {
        stopRun('Calls are failing to connect — stopped. Check the phone and try again.')
        return
      }
      const t = setTimeout(() => { advance() }, 1500)
      return () => clearTimeout(t)
    }
  }, [callState])   // eslint-disable-line react-hooks/exhaustive-deps

  async function dial(l: Lead) {
    if (busy || !deviceReady) return
    await placeCall(
      {
        id: l.contactId, contactId: l.contactId, name: l.name, phone: l.phone,
        email: '', company: '', source: 'todays-leads', tags: [], lastActivity: l.createdAt,
      },
      { firm: l.firm, numberPool: POOL, stageName: l.stage },
    )
    /* Reflect the claim immediately rather than waiting for the next poll —
       ten seconds is long enough for a second rep to start the same row. */
    setBoard(b => b && ({
      ...b,
      leads: b.leads.map(x => x.contactId === l.contactId
        ? { ...x, liveRep: name || 'you', liveSince: new Date().toISOString() } : x),
    }))
  }

  return (
    <div className="p-4 sm:p-6 max-w-5xl mx-auto">
      <div className="flex items-center gap-3 mb-1">
        <h1 className="text-xl font-bold text-foreground">Today&apos;s Leads</h1>

        <div className="ml-auto flex items-center gap-2">
          <button
            onClick={() => load(true)}
            className="flex items-center gap-1.5 text-xs text-muted-foreground hover:text-foreground"
          >
            <RefreshCw className="w-3.5 h-3.5" /> Refresh
          </button>

          {/* Start works the list top-down the way the main dialer does:
              dial, wait for the call to end, dial the next. Stop halts the
              advance and leaves the call in progress alone. */}
          {running ? (
            <button
              onClick={() => stopRun('Stopped.')}
              className="flex items-center gap-1.5 text-xs font-semibold px-3 py-1.5 rounded-lg
                         bg-destructive text-destructive-foreground"
            >
              <Square className="w-3.5 h-3.5" /> Stop
            </button>
          ) : (
            <button
              onClick={startRun}
              disabled={!deviceReady || (board?.leads.length ?? 0) === 0}
              className="flex items-center gap-1.5 text-xs font-semibold px-3 py-1.5 rounded-lg
                         bg-accent text-accent-foreground disabled:opacity-40"
            >
              <Play className="w-3.5 h-3.5" /> Start
            </button>
          )}
        </div>
      </div>
      <p className="text-xs text-muted-foreground mb-4">
        Leads that arrived from 12:00 AM Eastern, oldest first. NR, Follow Up, Chase and
        Contract Sent only.
      </p>

      {/* Day tabs */}
      <div className="flex items-center gap-1.5 mb-4">
        {[0, 1, 2].map(n => (
          <button
            key={n}
            onClick={() => setDay(n)}
            className={`px-3 py-1.5 rounded-lg text-xs font-semibold border transition-colors ${
              day === n
                ? 'bg-accent text-accent-foreground border-accent'
                : 'bg-card text-muted-foreground border-border hover:text-foreground'}`}
          >
            {n === 0 ? 'Today' : n === 1 ? 'Yesterday' : '2 days ago'}
          </button>
        ))}
        {board && (
          <span className="ml-auto text-xs text-muted-foreground tabular-nums">
            {board.counts.total} leads · {board.counts.onCall} on a call now
          </span>
        )}
      </div>

      {(running || note) && (
        <div className="mb-3 flex items-center gap-2 text-xs">
          {running && <span className="w-1.5 h-1.5 rounded-full bg-success animate-pulse shrink-0" />}
          <span className={running ? 'text-success font-medium' : 'text-muted-foreground'}>
            {running
              ? `Working the list — ${dialed.length} of ${board?.leads.length ?? 0} dialled`
              : note}
          </span>
        </div>
      )}

      {board && board.dedicatedNumbers === 0 && (
        <div className="mb-4 rounded-lg border border-warning/30 bg-warning/10 px-4 py-2.5">
          <p className="text-xs text-warning">
            No caller IDs are reserved to this board yet, so calls fall back to the default
            number. Run <code className="font-mono">migration_todays_leads.sql</code> and add
            numbers to the <code className="font-mono">todays-leads</code> pool.
          </p>
        </div>
      )}

      {err && (
        <p className="mb-4 text-sm text-destructive bg-destructive/10 border border-destructive/30 rounded-lg px-4 py-2">
          {err}
        </p>
      )}

      {loading && !board ? (
        <p className="py-10 text-center text-sm text-muted-foreground">Loading…</p>
      ) : !board || board.leads.length === 0 ? (
        <p className="py-10 text-center text-sm text-muted-foreground">
          Nothing callable arrived on {board?.window.date ?? 'this day'}.
        </p>
      ) : (
        <div className="bg-card rounded-xl border border-border overflow-hidden">
          <div className="divide-y divide-border">
            {board.leads.map((l, i) => {
              const onCall = !!l.liveRep
              const mine = onCall && (l.liveRep ?? '').toLowerCase() === (name ?? '').toLowerCase()
              return (
                <div
                  key={l.contactId}
                  className={`flex items-center gap-3 px-3 py-2.5 ${onCall ? 'bg-success/5' : ''}`}
                >
                  <span className={`w-6 shrink-0 text-[11px] tabular-nums ${
                    dialed.includes(l.contactId)
                      ? 'text-accent font-semibold' : 'text-muted-foreground/60'}`}>
                    {i + 1}
                  </span>

                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-2">
                      <p className="text-sm font-medium text-foreground truncate">{l.name}</p>
                      <span className="text-[10px] font-semibold px-1.5 py-0.5 rounded bg-muted text-muted-foreground shrink-0">
                        {shortStage(l.stage)}
                      </span>
                      {l.lang === 'es' && (
                        <span className="text-[10px] font-semibold px-1.5 py-0.5 rounded bg-accent/15 text-accent shrink-0">
                          ES
                        </span>
                      )}
                    </div>
                    <p className="text-[11px] text-muted-foreground truncate">
                      {[
                        `in ${clockTime(l.createdAt)}`,
                        FIRM_LABEL[l.firm] ?? l.firm.toUpperCase(),
                        l.phone,
                      ].join(' · ')}
                    </p>

                    {/* What the floor is doing with this row. */}
                    {onCall ? (
                      <p className="text-[11px] font-medium text-success flex items-center gap-1 mt-0.5">
                        <span className="w-1.5 h-1.5 rounded-full bg-success animate-pulse" />
                        {mine ? 'You are on this call' : `${l.liveRep} is on this call`}
                        {l.liveSince && ` · ${ago(l.liveSince)}`}
                      </p>
                    ) : l.lastCall ? (
                      <p className="text-[11px] text-muted-foreground mt-0.5">
                        Called by {l.lastCall.rep} {ago(l.lastCall.at)}
                        {l.lastCall.disposition ? ` · ${l.lastCall.disposition}` : ''}
                      </p>
                    ) : l.queuedFor ? (
                      <p className="text-[11px] text-muted-foreground mt-0.5">
                        Held in {l.queuedFor}&apos;s queue
                      </p>
                    ) : null}
                  </div>

                  <button
                    onClick={() => dial(l)}
                    disabled={busy || onCall || !deviceReady}
                    title={
                      onCall ? 'Someone is on this call' :
                      !deviceReady ? 'Phone not ready' :
                      busy ? 'Finish your current call first' : `Call ${l.name}`
                    }
                    className="flex items-center gap-1.5 shrink-0 text-[11px] font-semibold px-2.5 py-1.5
                               rounded-md bg-accent text-accent-foreground disabled:opacity-30
                               disabled:cursor-not-allowed"
                  >
                    {busy && mine
                      ? <Loader2 className="w-3.5 h-3.5 animate-spin" />
                      : <Phone className="w-3.5 h-3.5" />}
                    Call
                  </button>
                </div>
              )
            })}
          </div>
        </div>
      )}
    </div>
  )
}
