import { NextRequest, NextResponse } from 'next/server'
import { createClient } from '@supabase/supabase-js'
import { fillBuffer, REMOVED_BY_REP } from '@/app/dialer/_lib/queue-engine'
import { alertLeadRemoved } from '@/app/dialer/_lib/burst-slack'

function supabaseAdmin() {
  return createClient(process.env.NEXT_PUBLIC_SUPABASE_URL!, process.env.SUPABASE_SERVICE_ROLE_KEY!)
}

/* A rep taking a lead off their own list.

   Cancelled, not completed. The distinction is the whole point: a
   completed attempt is a call that happened and counts toward the rep's
   day, while this is a call that deliberately did not. Nothing is written
   to dialer_calls, so the Today counter does not move.

   Every remaining attempt for the same contact today goes with it —
   removing the first of six slots and leaving the other five would hand
   the same lead back two hours later.

   The buffer is refilled in the same request so the rep's list is five
   again by the time the response lands, rather than four until the next
   poll. */
export async function POST(req: NextRequest) {
  const { queueId, rep, reason } = await req.json().catch(() => ({} as any))
  if (!queueId || !rep) {
    return NextResponse.json({ error: 'queueId and rep required' }, { status: 400 })
  }

  const db  = supabaseAdmin()
  const now = new Date().toISOString()

  const { data: attempt } = await db.from('dialer_attempts')
    .select('id, contact_id, contact_name, phone, firm, plan_date').eq('id', queueId).maybeSingle()
  if (!attempt) return NextResponse.json({ error: 'No such lead in the queue' }, { status: 404 })

  await db.from('dialer_attempts')
    .update({ status: 'cancelled', buffered_for: null, buffered_at: null,
              leased_by: null, leased_at: null, lease_expires_at: null, updated_at: now })
    .eq('contact_id', attempt.contact_id)
    .eq('plan_date', attempt.plan_date)
    .in('status', ['pending', 'buffered', 'leased'])

  /* Suppressed for the rest of the day, so the next sweep does not simply
     re-plan the lead it was just told to drop. */
  await db.from('dialer_lead_state').upsert(
    {
      contact_id: attempt.contact_id, suppressed: true, updated_at: now,
      /* Recorded so this is distinguishable from a number that actually
         opted out. Without it every removal read as a DNC registration. */
      suppressed_at: now, suppressed_reason: REMOVED_BY_REP,
    },
    { onConflict: 'contact_id' },
  )

  alertLeadRemoved({
    contactName: attempt.contact_name ?? null,
    phone:       attempt.phone ?? null,
    firm:        attempt.firm ?? null,
    removedBy:   rep,
    reason:      typeof reason === 'string' && reason.trim() ? reason.trim() : null,
  })

  const filled = await fillBuffer(rep, 5).catch(() => [])
  return NextResponse.json({ ok: true, backfilled: filled.length })
}
