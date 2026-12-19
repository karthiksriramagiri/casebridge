'use client'

import { useCallback, useEffect, useState } from 'react'
import { format, parseISO } from 'date-fns'
import { PageHeader, PageBody } from '@/app/teams/_components/shared'

/* Every rep's paycheck, with the two corrections that matter before payday.

   It reads the same calculation the rep's own page does, so what an admin
   approves here is literally what the rep is shown. The edits write to the
   records underneath — a shift's clock times, a case's status — rather
   than to the cheque, so correcting one corrects it everywhere. */

interface Rep { id: string; name: string }
interface Session { id: string; clock_in: string; clock_out: string | null; hours: number; pay: number }
interface DaySession { date: string; totalHours: number; totalPay: number; sessions: Session[] }
interface CaseRow {
  id: string; name: string; date: string; commission: number
  tier?: number; closeNumber?: number; clearsOn?: string; cleared?: boolean
}
interface Replaced { id: string; name: string; date: string }
interface Paycheck {
  period: { start: string; end: string; nextPayDate: string }
  hours: { total: number; dailySessions: DaySession[] }
  cases: { eligibleThisPeriod: CaseRow[]; pending: CaseRow[]; replaced: Replaced[] }
  pay: { hourlyRate: number; hourlyEarnings: number; commissionSigned: number; totalEstimated: number }
}

const money = (n: number) => `$${n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`
const timeVal = (iso: string | null) => (iso ? new Date(iso).toISOString().slice(0, 16) : '')

export default function AdminPaychecksPage() {
  const [reps, setReps] = useState<Rep[]>([])
  const [active, setActive] = useState('')
  const [pc, setPc] = useState<Paycheck | null>(null)
  const [loading, setLoading] = useState(true)
  const [busy, setBusy] = useState<string | null>(null)
  const [err, setErr] = useState('')
  const [editing, setEditing] = useState<Session | null>(null)
  const [inVal, setInVal] = useState('')
  const [outVal, setOutVal] = useState('')

  useEffect(() => {
    fetch('/api/teams/admin/paychecks')
      .then(r => r.json())
      .then(d => {
        setReps(d.reps || [])
        if (d.reps?.length) setActive(d.reps[0].id)
        else setLoading(false)
      })
      .catch(() => { setErr('Could not load reps.'); setLoading(false) })
  }, [])

  const load = useCallback(async (id: string) => {
    if (!id) return
    setLoading(true)
    try {
      const res = await fetch(`/api/teams/admin/paychecks?profileId=${id}`)
      const d = await res.json()
      if (!res.ok) throw new Error(d.error || 'Failed to load')
      setPc(d.paycheck); setErr('')
    } catch (e) { setErr((e as Error).message) }
    setLoading(false)
  }, [])

  useEffect(() => { if (active) load(active) }, [active, load])

  async function patch(body: Record<string, unknown>, key: string) {
    setBusy(key)
    try {
      const res = await fetch('/api/teams/admin/paychecks', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      })
      const d = await res.json()
      if (!res.ok) throw new Error(d.error || 'Failed')
      setErr('')
      await load(active)
    } catch (e) { setErr((e as Error).message) }
    setBusy(null)
  }

  return (
    <>
      <PageHeader
        title="Paychecks"
        description="Each rep's current cheque, exactly as they see it. Fix a mis-clocked shift or mark a case replaced before payday."
      />
      <PageBody>
        <div className="flex flex-wrap gap-2 mb-5">
          {reps.map(r => (
            <button
              key={r.id}
              onClick={() => setActive(r.id)}
              className={`px-3.5 py-2 rounded-lg text-sm font-semibold border transition-colors ${
                active === r.id
                  ? 'bg-accent text-accent-foreground border-accent'
                  : 'bg-card text-muted-foreground border-border hover:text-foreground'
              }`}
            >{r.name}</button>
          ))}
        </div>

        {err && (
          <p className="mb-4 text-sm text-destructive bg-destructive/10 border border-destructive/30 rounded-lg px-4 py-2">{err}</p>
        )}

        {loading ? <p className="text-sm text-muted-foreground py-6">Loading…</p> : !pc ? null : (
          <>
            {/* Totals */}
            <div className="grid grid-cols-2 md:grid-cols-4 gap-3 mb-5">
              {[
                { l: 'Period', v: `${format(parseISO(pc.period.start), 'MMM d')} – ${format(new Date(new Date(pc.period.end).getTime() - 86400000), 'MMM d')}` },
                { l: 'Pay date', v: pc.period.nextPayDate },
                { l: `Hours @ ${money(pc.pay.hourlyRate)}`, v: `${pc.hours.total} h · ${money(pc.pay.hourlyEarnings)}` },
                { l: 'Commission', v: money(pc.pay.commissionSigned) },
              ].map(c => (
                <div key={c.l} className="bg-card rounded-xl border border-border px-4 py-3">
                  <p className="text-xs text-muted-foreground">{c.l}</p>
                  <p className="text-sm font-bold text-foreground mt-0.5">{c.v}</p>
                </div>
              ))}
            </div>
            <div className="bg-card rounded-xl border border-border px-4 py-3 mb-6 flex items-center justify-between">
              <span className="text-sm font-semibold text-foreground">Estimated total</span>
              <span className="text-lg font-bold text-success">{money(pc.pay.totalEstimated)}</span>
            </div>

            {/* Hours */}
            <h2 className="text-sm font-bold text-foreground mb-2">Hours</h2>
            <div className="bg-card rounded-xl border border-border overflow-hidden mb-6">
              {pc.hours.dailySessions.length === 0 ? (
                <p className="px-5 py-5 text-sm text-muted-foreground">No shifts this period.</p>
              ) : pc.hours.dailySessions.map(d => (
                <div key={d.date} className="border-b border-border last:border-0">
                  <div className="flex items-center justify-between px-5 py-2 bg-muted/30">
                    <span className="text-xs font-semibold text-foreground">{format(parseISO(d.date), 'EEE MMM d')}</span>
                    <span className="text-xs text-muted-foreground">{d.totalHours} h · {money(d.totalPay)}</span>
                  </div>
                  {d.sessions.map(s => (
                    <div key={s.id} className="flex items-center justify-between px-5 py-2">
                      <span className="text-xs text-muted-foreground">
                        {format(new Date(s.clock_in), 'h:mm a')} – {s.clock_out ? format(new Date(s.clock_out), 'h:mm a') : <em>still clocked in</em>}
                        <span className="ml-2 opacity-70">{s.hours} h</span>
                      </span>
                      <button
                        onClick={() => { setEditing(s); setInVal(timeVal(s.clock_in)); setOutVal(timeVal(s.clock_out)) }}
                        className="text-xs font-semibold px-2.5 py-1 rounded-md border border-border text-muted-foreground hover:text-foreground"
                      >Edit</button>
                    </div>
                  ))}
                </div>
              ))}
            </div>

            {/* Commission */}
            <h2 className="text-sm font-bold text-foreground mb-2">
              Commission <span className="font-normal text-muted-foreground">({pc.cases.eligibleThisPeriod.length} cases)</span>
            </h2>
            <div className="bg-card rounded-xl border border-border overflow-hidden mb-6">
              {pc.cases.eligibleThisPeriod.length === 0 ? (
                <p className="px-5 py-5 text-sm text-muted-foreground">No commission this period.</p>
              ) : (
                <div className="divide-y divide-border">
                  {pc.cases.eligibleThisPeriod.map(c => (
                    <div key={c.id} className="flex items-center justify-between gap-3 px-5 py-2.5">
                      <div className="min-w-0">
                        <p className="text-sm font-semibold text-foreground truncate">
                          {c.name}
                          {c.tier != null && <span className="ml-1.5 text-xs font-normal text-muted-foreground">(Tier {c.tier}, #{c.closeNumber})</span>}
                        </p>
                        <p className="text-xs text-muted-foreground">
                          Signed {c.date ? format(parseISO(c.date), 'MMM d') : '—'}
                          {c.clearsOn && ` · clears ${format(parseISO(c.clearsOn), 'MMM d')}`}
                        </p>
                      </div>
                      <div className="flex items-center gap-2 shrink-0">
                        <span className="text-sm font-bold text-success">+{money(c.commission)}</span>
                        <button
                          onClick={() => patch({ caseId: c.id, replaced: true }, c.id)}
                          disabled={busy === c.id}
                          className="text-xs font-semibold px-2.5 py-1 rounded-md border border-warning/40 text-warning hover:bg-warning/10 disabled:opacity-50"
                        >Mark replaced</button>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>

            {/* Replaced */}
            {pc.cases.replaced.length > 0 && (
              <>
                <h2 className="text-sm font-bold text-foreground mb-2">Replaced</h2>
                <div className="bg-muted/40 rounded-xl border border-border overflow-hidden divide-y divide-border">
                  {pc.cases.replaced.map(c => (
                    <div key={c.id} className="flex items-center justify-between gap-3 px-5 py-2.5">
                      <div className="min-w-0">
                        <p className="text-sm font-semibold text-muted-foreground line-through truncate">{c.name}</p>
                        <p className="text-xs text-muted-foreground">Signed {c.date ? format(parseISO(c.date), 'MMM d') : '—'}</p>
                      </div>
                      <button
                        onClick={() => patch({ caseId: c.id, replaced: false }, c.id)}
                        disabled={busy === c.id}
                        className="shrink-0 text-xs font-semibold px-2.5 py-1 rounded-md border border-border text-muted-foreground hover:text-foreground disabled:opacity-50"
                      >Undo</button>
                    </div>
                  ))}
                </div>
              </>
            )}
          </>
        )}

        {/* Edit a shift */}
        {editing && (
          <div className="fixed inset-0 z-50 bg-black/40 flex items-center justify-center p-4" onClick={() => setEditing(null)}>
            <div className="bg-card rounded-xl border border-border p-5 w-full max-w-sm" onClick={e => e.stopPropagation()}>
              <h3 className="font-semibold text-foreground mb-1">Edit shift</h3>
              <p className="text-xs text-muted-foreground mb-4">
                Hours are recomputed from these times — there is no separate hours figure to keep in step.
              </p>
              <label className="block text-xs font-semibold text-muted-foreground mb-1">Clock in</label>
              <input type="datetime-local" value={inVal} onChange={e => setInVal(e.target.value)}
                     className="w-full mb-3 px-3 py-2 rounded-lg border border-border bg-background text-sm text-foreground" />
              <label className="block text-xs font-semibold text-muted-foreground mb-1">Clock out</label>
              <input type="datetime-local" value={outVal} onChange={e => setOutVal(e.target.value)}
                     className="w-full mb-4 px-3 py-2 rounded-lg border border-border bg-background text-sm text-foreground" />
              <div className="flex gap-2 justify-end">
                <button onClick={() => setEditing(null)}
                        className="text-sm px-3 py-1.5 rounded-md border border-border text-muted-foreground">Cancel</button>
                <button
                  disabled={busy === editing.id}
                  onClick={async () => {
                    const id = editing.id
                    await patch({
                      entryId: id,
                      clock_in: inVal ? new Date(inVal).toISOString() : undefined,
                      clock_out: outVal ? new Date(outVal).toISOString() : '',
                    }, id)
                    setEditing(null)
                  }}
                  className="text-sm font-semibold px-3 py-1.5 rounded-md bg-accent text-accent-foreground disabled:opacity-50"
                >Save</button>
              </div>
            </div>
          </div>
        )}
      </PageBody>
    </>
  )
}
