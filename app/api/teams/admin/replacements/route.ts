import { NextRequest, NextResponse } from 'next/server'
import { createClient } from '@/lib/supabase/server'
import { createClient as adminClient } from '@supabase/supabase-js'

/* Marking a signed case as replaced.

   A replacement is a case swapped for another: it pays no commission and
   does not count toward the month's tier. Until now the only way to record
   one was a hand-written UPDATE against ghl_leads, so the table drifted —
   47 cases the firms' own workbooks call replacements were still sitting in
   ghl_leads as signed, each one paying a rep for a case that had been
   swapped out.

   This is the same edit, made where somebody can see what they are doing:
   one tab per closer, every case they signed, and the workbook's answer
   beside each so a disagreement is visible rather than discovered at
   payroll. The toggle goes both ways — marking a case replaced by mistake
   has to be undoable, or nobody will touch it.

   ghl_leads is the table the pay page reads, so this is the edit that moves
   money. invoice_cases is imported from the workbooks and is never written
   here; where the two disagree, a human decides which is right. */

const admin = adminClient(
  process.env.NEXT_PUBLIC_SUPABASE_URL!,
  process.env.SUPABASE_SERVICE_ROLE_KEY!
)

async function requireAdmin() {
  const supabase = await createClient()
  const { data: { session } } = await supabase.auth.getSession()
  const user = session?.user ?? null
  if (!user) return null
  const { data: profile } = await supabase.from('profiles').select('role').eq('id', user.id).single()
  if (!profile || profile.role !== 'admin') return null
  return user
}

/** Last ten digits, so a workbook number and a GHL one compare equal. */
function phoneKey(v: unknown): string {
  const digits = String(v ?? '').replace(/\D/g, '')
  return digits.length >= 10 ? digits.slice(-10) : ''
}

const nameKey = (v: unknown) => String(v ?? '').toLowerCase().split(/\s+/).filter(Boolean).join(' ')

export async function GET(req: NextRequest) {
  const user = await requireAdmin()
  if (!user) return NextResponse.json({ error: 'Forbidden' }, { status: 403 })

  const closer = req.nextUrl.searchParams.get('closer')

  const { data: leads, error } = await admin
    .from('ghl_leads')
    .select('id, contact_name, contact_phone, closer, closed_by_profile_id, case_status, qualified_at, invoice_code, firm_id, firms(name, slug)')
    .not('qualified_at', 'is', null)
    .order('qualified_at', { ascending: false })
    .limit(5000)

  if (error) return NextResponse.json({ error: error.message }, { status: 500 })

  const rows = leads ?? []

  /* The tabs. Keyed on the `closer` text because that is what the pay page
     matches on — closed_by_profile_id is null on most rows. */
  const byCloser = new Map<string, { signed: number; replaced: number }>()
  for (const r of rows) {
    const name = (r.closer || '').trim()
    if (!name) continue
    const t = byCloser.get(name) ?? { signed: 0, replaced: 0 }
    if ((r.case_status || '').toLowerCase() === 'replacement') t.replaced++
    else t.signed++
    byCloser.set(name, t)
  }
  const reps = [...byCloser.entries()]
    .map(([name, t]) => ({ name, ...t }))
    .sort((a, b) => b.signed + b.replaced - (a.signed + a.replaced))

  if (!closer) return NextResponse.json({ reps, cases: [] })

  /* What the firms' workbooks say, so the page can flag a case the
     workbook already calls a replacement while ghl_leads still pays it. */
  const { data: workbook } = await admin
    .from('invoice_cases')
    .select('full_name, phone, signed_on, status, firm_id')
    .eq('status', 'replacement')
    .limit(5000)

  const wbName = new Set<string>()
  const wbPhone = new Set<string>()
  for (const w of workbook ?? []) {
    if (w.full_name) wbName.add(`${w.firm_id}|${nameKey(w.full_name)}`)
    const p = phoneKey(w.phone)
    if (p) wbPhone.add(`${w.firm_id}|${p}`)
  }

  const cases = rows
    .filter((r) => (r.closer || '').trim().toLowerCase() === closer.trim().toLowerCase())
    .map((r) => {
      const firm = (r as any).firms
      const inWorkbook =
        wbName.has(`${r.firm_id}|${nameKey(r.contact_name)}`) ||
        (!!phoneKey(r.contact_phone) && wbPhone.has(`${r.firm_id}|${phoneKey(r.contact_phone)}`))
      return {
        id: r.id,
        name: r.contact_name || 'Unknown',
        signedOn: String(r.qualified_at ?? '').slice(0, 10),
        status: (r.case_status || '').toLowerCase(),
        invoiceCode: r.invoice_code || null,
        firmName: firm?.name ?? null,
        /* True when the workbook calls this a replacement. Shown, never
           applied on its own — the workbook and ghl_leads disagree in both
           directions and a human settles it. */
        workbookReplaced: inWorkbook,
      }
    })

  return NextResponse.json({ reps, cases })
}

export async function PATCH(req: NextRequest) {
  const user = await requireAdmin()
  if (!user) return NextResponse.json({ error: 'Forbidden' }, { status: 403 })

  const { id, replaced } = await req.json().catch(() => ({} as any))
  if (!id || typeof replaced !== 'boolean') {
    return NextResponse.json({ error: 'id and replaced are required' }, { status: 400 })
  }

  /* Back to e_signed, not to null: e_signed is what a signed case reads as
     everywhere else, and null would drop it out of the counts that filter
     on the status rather than returning it to the cheque. */
  const status = replaced ? 'replacement' : 'e_signed'

  const { error } = await admin.from('ghl_leads').update({ case_status: status }).eq('id', id)
  if (error) return NextResponse.json({ error: error.message }, { status: 500 })

  return NextResponse.json({ ok: true, id, status })
}
