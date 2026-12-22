import { NextRequest, NextResponse } from 'next/server'
import { getNextAttempt, todayEastern, sortQueueCanonical } from '@/app/dialer/_lib/queue-engine'
import type { Attempt } from '@/app/dialer/_lib/queue-engine'
import { isNeverCallStage } from '@/app/dialer/_lib/queue-rules'

// POST /api/dialer/queue/next
// Pulls the rep's next leased attempt (top of their buffer) and returns it.
// The call-start flow uses the returned id as queueId.
//
// Also handles the legacy GET shape used by MiniQueue polling
// (returns up to `count` buffered attempts without leasing).
export async function POST(req: NextRequest) {
  const { rep } = await req.json().catch(() => ({}))
  if (!rep) return NextResponse.json({ error: 'rep required' }, { status: 400 })

  const attempt = await getNextAttempt(rep)
  if (!attempt) return NextResponse.json({ attempt: null })
  return NextResponse.json({ attempt, lead: attemptToLead(attempt) })
}

// GET — MiniQueue polls this to show the rep their upcoming buffer
export async function GET(req: NextRequest) {
  const rep   = req.nextUrl.searchParams.get('rep') ?? ''
  const count = parseInt(req.nextUrl.searchParams.get('count') ?? '10', 10)
  /* An empty rep is a broken session, not an empty queue. It used to return
     [] and the floor read "no leads" while five sat buffered server-side —
     Pablo's account was created without twilio_identity in its metadata, so
     the client sent rep='' and silently got nothing. Say what is wrong. */
  if (!rep) {
    return NextResponse.json({
      leads: [],
      reason: 'No rep identity on this session. The signed-in user has no twilio_identity in their metadata — sign out and back in, or check dialer_users.',
    })
  }

  const { createClient } = await import('@supabase/supabase-js')
  const db    = createClient(process.env.NEXT_PUBLIC_SUPABASE_URL!, process.env.SUPABASE_SERVICE_ROLE_KEY!)
  const today = todayEastern()

  /* Clear out anything the rep is holding that must not be dialled, then
     refill.

     A buffered row keeps the stage its lead was in when the plan was built.
     When a stage stops being callable — Appointment Scheduled and MIA both
     did — those rows are filtered out of the list below but still occupy a
     slot in the buffer, so the rep sees four leads under a heading that
     says five and the missing one never comes back. Cancelling them frees
     the slot so the refill can replace it with something dialable. */
  const { data: holding } = await db.from('dialer_attempts')
    .select('id, stage_name')
    .eq('plan_date', today)
    .eq('status', 'buffered')
    .eq('buffered_for', rep)
  const dead = (holding ?? []).filter(a => isNeverCallStage(a.stage_name)).map(a => a.id)
  if (dead.length) {
    await db.from('dialer_attempts')
      .update({ status: 'cancelled', buffered_for: null, buffered_at: null, updated_at: new Date().toISOString() })
      .in('id', dead)
  }

  const { fillBuffer } = await import('@/app/dialer/_lib/queue-engine')
  await fillBuffer(rep, count).catch(console.error)

  // Return current buffer (buffered + leased attempts for this rep)
  const { data } = await db.from('dialer_attempts')
    .select('*')
    .eq('plan_date', today)
    .in('status', ['buffered', 'leased'])
    .or(`buffered_for.eq.${rep},leased_by.eq.${rep}`)
    .order('buffered_at',    { ascending: true })
    .order('is_callback',    { ascending: false })
    .order('is_carryover',   { ascending: false })
    .order('priority',       { ascending: false })
    .order('attempt_number', { ascending: true })
    .order('created_at',     { ascending: true })
    .order('id',             { ascending: true })
    .limit(count)

  /* Show them in the order they will be dialed, not the order they happened
     to be buffered in — the same order as the admin queue. */
  /* Last gate before a number reaches a rep.

     The sweep already refuses these stages, but an attempt carries the stage
     its lead was in when the plan was built. A lead that signs at ten still
     holds the pending Chase row planned at nine, and nothing between here and
     the handset would have stopped it being dialled. Checked on the way out
     so the rule holds for rows that are already in the plan, however they
     got there. */
  const callable = ((data ?? []) as Attempt[]).filter(a => !isNeverCallStage(a.stage_name))
  const ordered = await sortQueueCanonical(callable)
  const leads = ordered.map(a => attemptToLead(a as Attempt))

  /* An empty queue has two very different causes and they looked identical to
     the rep. If this identity is not an active REP it can never be served, so
     say that instead of showing a blank list for the rest of the shift. */
  if (leads.length === 0) {
    const { data: who } = await db.from('dialer_users')
      .select('role, active')
      .eq('twilio_identity', rep)
      .maybeSingle()
    if (!who || who.role !== 'REP' || !who.active) {
      return NextResponse.json({
        leads: [],
        reason: `"${rep}" is not an active dialer rep, so the queue cannot serve it. Check the sign-in identity in dialer_users.`,
      })
    }
  }

  return NextResponse.json({ leads })
}

function attemptToLead(a: Attempt) {
  const isCallback = a.is_callback && !!a.callback_at &&
    new Date(a.callback_at) <= new Date(Date.now() + 60_000)
  return {
    // Shape matches what MiniQueue / agent page expects (QueueLead)
    id:               a.id,
    queueId:          a.id,
    contactId:        a.contact_id,
    contact_id:       a.contact_id,
    contact_name:     a.contact_name,
    name:             a.contact_name,
    phone:            a.phone,
    firm:             a.firm,
    stage_name:       a.stage_name,
    stageName:        a.stage_name,
    timezone:         a.lead_timezone,
    lead_timezone:    a.lead_timezone,
    isCallback,
    is_callback:      a.is_callback,
    callback_at:      a.callback_at,
    callbackAt:       a.callback_at,
    callbackContext:  (a as any).callback_context ?? null,
    ownerRepIdentity: a.owner_rep,
    owner_rep:        a.owner_rep,
    priority:         a.priority,
    // New fields
    /* The client ranks what it is shown, so it needs what the ladder reads.
       Without lead_created_at every lead renders as its stage and a rep
       cannot tell a twenty-minute-old lead from a three-week-old one. */
    lead_created_at:  (a as any).lead_created_at ?? a.stage_changed_at ?? null,
    stage_changed_at: a.stage_changed_at ?? null,
    attempt_number:   a.attempt_number,
    attempts_total:   a.attempts_total,
    is_carryover:     a.is_carryover,
    due_from:         a.due_from,
    due_until:        a.due_until,
    status:           a.status,
  }
}
