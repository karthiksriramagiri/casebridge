'use client'

import { useCallback, useEffect, useState } from 'react'
import { format, parseISO } from 'date-fns'
import { PageHeader, PageBody } from '@/app/teams/_components/shared'

/* Emily's dashboard.

   Two questions, in this order. Who is she having to chase — the thing
   that was asked for. And is she right — the thing that decides whether
   the first number means anything.

   The second is here because a nudge aimed at the wrong person costs
   more than a missed one. Reply rate is the closest available proxy: a
   rep who answers is usually a rep who was genuinely away; a run of
   nudges nobody answers means she is wrong, or being ignored, and both
   need acting on. Watch it after any change to what counts as idle. */

interface Live {
  name: string; clockedIn: boolean; onDialerCall: boolean
  idleMs: number | null; lastGhlCallEndedAt: number | null
  needsNudge: boolean; reason: string
}
interface RepRow {
  name: string; nudges: number; replied: number
  repliedRate: number | null; avgIdleMinutes: number | null
  lastNudgeAt: string | null; live: Live | null
}
interface Nudge {
  id: string; rep_name: string; reason: string
  idle_minutes: number | null; sent_at: string; replied_at: string | null
}
interface Data {
  days: number; ghlAvailable: boolean; total: number; replied: number
  byRep: RepRow[]; byHour: Record<string, number>
  recent: Nudge[]; live: Live[]
  setupNeeded?: boolean; migration?: string
}

const pct = (n: number | null) => n === null ? '—' : `${Math.round(n * 100)}%`

export default function EmilyPage() {
  const [d, setD] = useState<Data | null>(null)
  const [days, setDays] = useState(14)
  const [loading, setLoading] = useState(true)
  const [err, setErr] = useState('')

  const load = useCallback(async () => {
    setLoading(true)
    try {
      const res = await fetch(`/api/teams/admin/emily?days=${days}`)
      const j = await res.json()
      if (!res.ok) throw new Error(j.error || 'Failed to load')
      setD(j); setErr('')
    } catch (e) { setErr((e as Error).message) }
    setLoading(false)
  }, [days])

  useEffect(() => { load() }, [load])

  if (d?.setupNeeded) {
    return (
      <>
        <PageHeader title="Emily" description="Floor monitoring" />
        <PageBody>
          <div className="rounded-xl border border-warning/30 bg-warning/10 px-5 py-4">
            <p className="text-sm font-semibold text-warning">Not set up yet</p>
            <p className="text-xs text-warning/90 mt-1">
              Run <code className="font-mono">{d.migration}</code> in the Supabase SQL editor.
              Emily has nowhere to record what she sends until that table exists.
            </p>
          </div>
        </PageBody>
      </>
    )
  }

  const maxHour = Math.max(1, ...Object.values(d?.byHour ?? {}))

  return (
    <>
      <PageHeader
        title="Emily"
        description="Who she is chasing, how often, and whether the nudges are landing."
      />
      <PageBody>
        <div className="flex items-center gap-2 mb-5">
          {[7, 14, 30].map(n => (
            <button
              key={n}
              onClick={() => setDays(n)}
              className={`px-3 py-1.5 rounded-lg text-xs font-semibold border transition-colors ${
                days === n ? 'bg-accent text-accent-foreground border-accent'
                           : 'bg-card text-muted-foreground border-border hover:text-foreground'}`}
            >{n} days</button>
          ))}
          {d && !d.ghlAvailable && (
            <span className="ml-auto text-xs text-warning">
              GHL unreachable — live column is not judging anyone right now
            </span>
          )}
        </div>

        {err && <p className="mb-4 text-sm text-destructive bg-destructive/10 border border-destructive/30 rounded-lg px-4 py-2">{err}</p>}
        {loading && !d ? <p className="text-sm text-muted-foreground py-6">Loading…</p> : d && (
          <>
            {/* Headline */}
            <div className="grid grid-cols-2 md:grid-cols-4 gap-3 mb-6">
              {[
                { l: 'Nudges sent', v: String(d.total) },
                { l: 'Replied to', v: `${d.replied} · ${pct(d.total ? d.replied / d.total : null)}` },
                { l: 'On shift now', v: String(d.live.filter(r => r.clockedIn).length) },
                { l: 'Idle right now', v: String(d.live.filter(r => r.needsNudge).length) },
              ].map(c => (
                <div key={c.l} className="bg-card rounded-xl border border-border px-4 py-3">
                  <p className="text-xs text-muted-foreground">{c.l}</p>
                  <p className="text-lg font-bold text-foreground mt-0.5">{c.v}</p>
                </div>
              ))}
            </div>

            {/* Per rep */}
            <h2 className="text-sm font-bold text-foreground mb-2">By rep</h2>
            <div className="bg-card rounded-xl border border-border overflow-hidden mb-6">
              <table className="w-full text-sm">
                <thead className="bg-muted/40 text-xs text-muted-foreground">
                  <tr>
                    <th className="text-left px-4 py-2 font-semibold">Rep</th>
                    <th className="text-right px-3 py-2 font-semibold">Nudges</th>
                    <th className="text-right px-3 py-2 font-semibold">Replied</th>
                    <th className="text-right px-3 py-2 font-semibold">Avg idle</th>
                    <th className="text-left px-4 py-2 font-semibold">Right now</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-border">
                  {d.byRep.map(r => (
                    <tr key={r.name}>
                      <td className="px-4 py-2.5 font-medium text-foreground capitalize">{r.name}</td>
                      <td className="px-3 py-2.5 text-right tabular-nums font-semibold">
                        {r.nudges || <span className="text-muted-foreground">—</span>}
                      </td>
                      <td className="px-3 py-2.5 text-right tabular-nums text-muted-foreground">
                        {r.nudges ? `${r.replied} · ${pct(r.repliedRate)}` : '—'}
                      </td>
                      <td className="px-3 py-2.5 text-right tabular-nums text-muted-foreground">
                        {r.avgIdleMinutes === null ? '—' : `${r.avgIdleMinutes}m`}
                      </td>
                      <td className="px-4 py-2.5">
                        {!r.live ? <span className="text-xs text-muted-foreground">—</span> : (
                          <span className={`text-xs ${r.live.needsNudge ? 'text-destructive font-semibold'
                            : r.live.clockedIn ? 'text-success' : 'text-muted-foreground'}`}>
                            {r.live.reason}
                          </span>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>

            {/* When she fires. A flat line across the day means the rule is
                about the shift; a spike means it is about one part of it. */}
            {Object.keys(d.byHour).length > 0 && (
              <>
                <h2 className="text-sm font-bold text-foreground mb-2">When she fires <span className="font-normal text-muted-foreground">(Eastern)</span></h2>
                <div className="bg-card rounded-xl border border-border px-4 py-4 mb-6">
                  <div className="flex items-end gap-1 h-24">
                    {Array.from({ length: 24 }, (_, h) => {
                      const n = d.byHour[String(h)] ?? 0
                      return (
                        <div key={h} className="flex-1 flex flex-col items-center gap-1" title={`${h}:00 — ${n}`}>
                          <div
                            className={`w-full rounded-sm ${n ? 'bg-accent' : 'bg-muted'}`}
                            style={{ height: `${Math.max(2, (n / maxHour) * 80)}px` }}
                          />
                          {h % 6 === 0 && <span className="text-[9px] text-muted-foreground">{h}</span>}
                        </div>
                      )
                    })}
                  </div>
                </div>
              </>
            )}

            {/* The log itself. The dashboard above is only trustworthy if
                the individual messages can be read back. */}
            <h2 className="text-sm font-bold text-foreground mb-2">Recent nudges</h2>
            <div className="bg-card rounded-xl border border-border overflow-hidden">
              {d.recent.length === 0 ? (
                <p className="px-4 py-6 text-center text-sm text-muted-foreground">
                  Nothing yet. She posts only when a monitored rep is clocked in, silent on the
                  dialer for 15 minutes, not on a GHL call, and has not finished one in the last 15 —
                  and never between 12:30am and 11am Eastern.
                </p>
              ) : (
                <div className="divide-y divide-border">
                  {d.recent.map(n => (
                    <div key={n.id} className="flex items-center justify-between gap-3 px-4 py-2.5">
                      <div className="min-w-0">
                        <p className="text-sm font-medium text-foreground capitalize">{n.rep_name}</p>
                        <p className="text-xs text-muted-foreground truncate">{n.reason}</p>
                      </div>
                      <div className="flex items-center gap-3 shrink-0">
                        {n.replied_at && (
                          <span className="text-[10px] font-semibold px-2 py-0.5 rounded-full bg-success/15 text-success">replied</span>
                        )}
                        <span className="text-xs text-muted-foreground tabular-nums">
                          {format(parseISO(n.sent_at), 'MMM d, h:mm a')}
                        </span>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </>
        )}
      </PageBody>
    </>
  )
}
