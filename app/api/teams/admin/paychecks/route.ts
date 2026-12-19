import { NextRequest, NextResponse } from 'next/server'
import { createClient } from '@/lib/supabase/server'
import { createClient as adminClient } from '@supabase/supabase-js'
import { buildPaycheck } from '@/lib/paycheck'

/* Every rep's paycheck, as the person paying it sees it.

   The same calculation the rep reads — lib/paycheck — so the two cannot
   disagree. What this adds is the ability to correct the two things that
   go wrong before payday: a shift clocked wrong, and a case that was
   swapped out after it signed.

   Both edits are writes to the records the cheque is built from rather
   than to the cheque itself. There is no override column: a corrected
   paycheck is a corrected timesheet plus a correctly marked case, so the
   rep's own page tells the same story without being told separately. */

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

export async function GET(req: NextRequest) {
  const user = await requireAdmin()
  if (!user) return NextResponse.json({ error: 'Forbidden' }, { status: 403 })

  const profileId = req.nextUrl.searchParams.get('profileId')

  const { data: profiles } = await admin
    .from('profiles')
    .select('id, name, role')
    .order('name')

  /* Anyone who could be owed a cheque: a rep on the books, or a name the
     ghl_leads `closer` column still pays. Someone who has left keeps their
     tab for as long as cases of theirs are still clearing. */
  const { data: closerRows } = await admin
    .from('ghl_leads')
    .select('closer')
    .not('closer', 'is', null)
    .limit(5000)

  const closerNames = new Set(
    (closerRows ?? []).map((r: any) => String(r.closer || '').trim().toLowerCase()).filter(Boolean)
  )

  const reps = (profiles ?? [])
    .filter((p: any) => p.role === 'rep' || closerNames.has(String(p.name || '').trim().toLowerCase()))
    .map((p: any) => ({ id: p.id, name: p.name }))

  if (!profileId) return NextResponse.json({ reps, paycheck: null })

  const me = (profiles ?? []).find((p: any) => p.id === profileId)
  if (!me) return NextResponse.json({ error: 'No such rep' }, { status: 404 })

  const paycheck = await buildPaycheck(admin, profileId, (me.name || '').trim())
  return NextResponse.json({ reps, rep: { id: me.id, name: me.name }, paycheck })
}

export async function PATCH(req: NextRequest) {
  const user = await requireAdmin()
  if (!user) return NextResponse.json({ error: 'Forbidden' }, { status: 403 })

  const body = await req.json().catch(() => ({} as any))

  /* Mark a case replaced, or put it back. Writes ghl_leads.case_status,
     which is what the cheque is built from — back to e_signed rather than
     null, because null drops out of counts that filter on the status. */
  if (body.caseId) {
    if (typeof body.replaced !== 'boolean') {
      return NextResponse.json({ error: 'replaced must be true or false' }, { status: 400 })
    }
    const { error } = await admin
      .from('ghl_leads')
      .update({ case_status: body.replaced ? 'replacement' : 'e_signed' })
      .eq('id', body.caseId)
    if (error) return NextResponse.json({ error: error.message }, { status: 500 })
    return NextResponse.json({ ok: true })
  }

  /* Correct a shift. The hours are never written — they are computed from
     the clock, so a corrected clock is a corrected figure everywhere, and
     an hours column set by hand would disagree with the sessions printed
     underneath it. */
  if (body.entryId) {
    const patch: Record<string, string | null> = {}
    if (typeof body.clock_in === 'string' && body.clock_in) patch.clock_in = body.clock_in
    if (typeof body.clock_out === 'string') patch.clock_out = body.clock_out || null
    if (Object.keys(patch).length === 0) {
      return NextResponse.json({ error: 'nothing to change' }, { status: 400 })
    }
    if (patch.clock_in && patch.clock_out && patch.clock_out <= patch.clock_in) {
      /* A session that ends before it starts is not negative work; it is a
         typo, and billableHoursForDay drops it silently. Refused here so
         the person making it finds out. */
      return NextResponse.json({ error: 'Clock-out must be after clock-in.' }, { status: 400 })
    }
    const { error } = await admin.from('time_entries').update(patch).eq('id', body.entryId)
    if (error) return NextResponse.json({ error: error.message }, { status: 500 })
    return NextResponse.json({ ok: true })
  }

  return NextResponse.json({ error: 'caseId or entryId is required' }, { status: 400 })
}
