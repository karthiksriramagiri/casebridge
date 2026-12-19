'use client'

import { useCallback, useEffect, useState } from 'react'
import { format, parseISO } from 'date-fns'
import { PageHeader, PageBody } from '@/app/teams/_components/shared'

/* Marking replacements, one closer at a time.

   Every case a rep signed, with a switch that takes it off their cheque.
   The firms' workbooks are shown beside it rather than applied: where the
   workbook already calls a case a replacement and ghl_leads still pays it,
   the row says so and a human decides. */

interface Rep { name: string; signed: number; replaced: number }
interface CaseRow {
  id: string
  name: string
  signedOn: string
  status: string
  invoiceCode: string | null
  firmName: string | null
  workbookReplaced: boolean
}

export default function AdminReplacementsPage() {
  const [reps, setReps] = useState<Rep[]>([])
  const [active, setActive] = useState<string>('')
  const [cases, setCases] = useState<CaseRow[]>([])
  const [loading, setLoading] = useState(true)
  const [busy, setBusy] = useState<string | null>(null)
  const [onlyMismatched, setOnlyMismatched] = useState(false)
  const [err, setErr] = useState('')

  useEffect(() => {
    fetch('/api/teams/admin/replacements')
      .then(r => r.json())
      .then(d => {
        const list: Rep[] = d.reps || []
        setReps(list)
        if (list.length > 0) setActive(list[0].name)
        else setLoading(false)
      })
      .catch(() => { setErr('Could not load reps.'); setLoading(false) })
  }, [])

  const load = useCallback(async (closer: string) => {
    if (!closer) return
    setLoading(true)
    try {
      const res = await fetch(`/api/teams/admin/replacements?closer=${encodeURIComponent(closer)}`)
      const d = await res.json()
      if (!res.ok) throw new Error(d.error || 'Failed to load')
      setCases(d.cases || [])
      if (d.reps) setReps(d.reps)
      setErr('')
    } catch (e) {
      setErr((e as Error).message)
    }
    setLoading(false)
  }, [])

  useEffect(() => { if (active) load(active) }, [active, load])

  async function toggle(row: CaseRow) {
    const replaced = row.status !== 'replacement'
    setBusy(row.id)
    /* Moved in the list straight away. The round trip is a database write
       on a page where somebody is working through thirty rows, and a
       switch that waits half a second each time gets clicked twice. */
    setCases(cs => cs.map(c => (c.id === row.id ? { ...c, status: replaced ? 'replacement' : 'e_signed' } : c)))
    try {
      const res = await fetch('/api/teams/admin/replacements', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: row.id, replaced }),
      })
      if (!res.ok) throw new Error((await res.json()).error || 'Failed')
      setReps(rs => rs.map(r => r.name !== active ? r : {
        ...r,
        signed: r.signed + (replaced ? -1 : 1),
        replaced: r.replaced + (replaced ? 1 : -1),
      }))
      setErr('')
    } catch (e) {
      // Put it back — the write did not land.
      setCases(cs => cs.map(c => (c.id === row.id ? { ...c, status: row.status } : c)))
      setErr((e as Error).message)
    }
    setBusy(null)
  }

  const mismatched = cases.filter(c => c.workbookReplaced && c.status !== 'replacement')
  const shown = onlyMismatched ? mismatched : cases

  return (
    <>
      <PageHeader
        title="Replacements"
        description="Mark a case as replaced to take it off a rep's cheque. Replacements pay no commission and do not count toward the monthly tier."
      />
      <PageBody>
        {/* One tab per closer */}
        <div className="flex flex-wrap gap-2 mb-5">
          {reps.map(r => (
            <button
              key={r.name}
              onClick={() => setActive(r.name)}
              className={`px-3.5 py-2 rounded-lg text-sm font-semibold border transition-colors ${
                active === r.name
                  ? 'bg-accent text-accent-foreground border-accent'
                  : 'bg-card text-muted-foreground border-border hover:text-foreground'
              }`}
            >
              {r.name}
              <span className="ml-2 text-xs font-normal opacity-70">
                {r.signed} signed{r.replaced > 0 ? ` · ${r.replaced} replaced` : ''}
              </span>
            </button>
          ))}
        </div>

        {err && (
          <p className="mb-4 text-sm text-destructive bg-destructive/10 border border-destructive/30 rounded-lg px-4 py-2">
            {err}
          </p>
        )}

        {mismatched.length > 0 && (
          /* The drift that made this page necessary, said once at the top. */
          <div className="mb-4 flex items-center justify-between gap-4 bg-warning/10 border border-warning/30 rounded-lg px-4 py-3">
            <p className="text-sm text-warning">
              <strong>{mismatched.length}</strong> case{mismatched.length === 1 ? ' is' : 's are'} marked
              replaced in the firm&rsquo;s workbook but still paying here.
            </p>
            <button
              onClick={() => setOnlyMismatched(v => !v)}
              className="shrink-0 text-xs font-semibold px-3 py-1.5 rounded-md border border-warning/40 text-warning hover:bg-warning/10"
            >
              {onlyMismatched ? 'Show all' : 'Show only these'}
            </button>
          </div>
        )}

        {loading ? (
          <p className="text-sm text-muted-foreground px-1 py-6">Loading…</p>
        ) : shown.length === 0 ? (
          <p className="text-sm text-muted-foreground px-1 py-6">
            {onlyMismatched ? 'Nothing out of step with the workbook.' : 'No cases for this rep.'}
          </p>
        ) : (
          <div className="bg-card rounded-xl border border-border overflow-hidden">
            <div className="divide-y divide-border">
              {shown.map(c => {
                const replaced = c.status === 'replacement'
                return (
                  <div key={c.id} className="flex items-center justify-between gap-4 px-5 py-3">
                    <div className="min-w-0">
                      <p className={`text-sm font-semibold truncate ${replaced ? 'text-muted-foreground line-through' : 'text-foreground'}`}>
                        {c.name}
                      </p>
                      <p className="text-xs text-muted-foreground">
                        {c.signedOn ? format(parseISO(c.signedOn), 'MMM d, yyyy') : '—'}
                        {c.firmName && ` · ${c.firmName}`}
                        {c.invoiceCode && ` · ${c.invoiceCode}`}
                      </p>
                    </div>
                    <div className="flex items-center gap-3 shrink-0">
                      {c.workbookReplaced && !replaced && (
                        <span className="text-xs font-semibold px-2 py-0.5 rounded-full bg-warning/15 text-warning">
                          Workbook says replaced
                        </span>
                      )}
                      <span className={`text-xs font-semibold px-2 py-0.5 rounded-full ${
                        replaced ? 'bg-muted text-muted-foreground' : 'bg-success/15 text-success'
                      }`}>
                        {replaced ? 'Replaced' : 'Signed'}
                      </span>
                      <button
                        onClick={() => toggle(c)}
                        disabled={busy === c.id}
                        className={`text-xs font-semibold px-3 py-1.5 rounded-md border transition-colors disabled:opacity-50 ${
                          replaced
                            ? 'border-border text-muted-foreground hover:text-foreground'
                            : 'border-warning/40 text-warning hover:bg-warning/10'
                        }`}
                      >
                        {replaced ? 'Undo' : 'Mark replaced'}
                      </button>
                    </div>
                  </div>
                )
              })}
            </div>
          </div>
        )}
      </PageBody>
    </>
  )
}
