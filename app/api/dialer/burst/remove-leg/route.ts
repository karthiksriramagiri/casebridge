import { NextRequest, NextResponse } from 'next/server'
import twilio from 'twilio'
import { createClient } from '@supabase/supabase-js'
import { alertLeadRemoved } from '@/app/dialer/_lib/burst-slack'

function supabaseAdmin() {
  return createClient(process.env.NEXT_PUBLIC_SUPABASE_URL!, process.env.SUPABASE_SERVICE_ROLE_KEY!)
}

/* A rep pulling one lead out of a running burst.

   Two things have to happen and neither is optional: the line has to be
   hung up, and the lead has to stop being called today. Doing only the
   first leaves the lead in the queue to be dialled again twenty minutes
   later by somebody else, which is exactly the outcome the rep was trying
   to prevent.

   Announced to Slack because removing a lead mid-burst is a judgement
   nobody else can see — the row simply vanishes from the queue — and the
   floor should be able to ask why. */
export async function POST(req: NextRequest) {
  const { legId, identity, reason } = await req.json().catch(() => ({} as any))
  if (!legId) return NextResponse.json({ error: 'legId required' }, { status: 400 })

  const db  = supabaseAdmin()
  const now = new Date().toISOString()

  const { data: leg } = await db.from('dialer_burst_legs')
    .select('*, dialer_bursts(rep_identity)').eq('id', legId).maybeSingle()
  if (!leg) return NextResponse.json({ error: 'No such leg' }, { status: 404 })

  if (leg.call_sid) {
    const client = twilio(process.env.TWILIO_ACCOUNT_SID!, process.env.TWILIO_AUTH_TOKEN!)
    await client.calls(leg.call_sid).update({ status: 'completed' }).catch(() => {})
  }

  await db.from('dialer_burst_legs')
    .update({ outcome: 'removed', resolved_at: now }).eq('id', legId)

  /* Off today's plan as well as off this burst. Cancelling the attempt is
     what stops the next sweep handing the same lead straight back. */
  if (leg.attempt_id) {
    await db.from('dialer_attempts')
      .update({ status: 'cancelled', buffered_for: null, buffered_at: null, updated_at: now })
      .eq('id', leg.attempt_id)
  }

  alertLeadRemoved({
    contactName: leg.contact_name ?? null,
    phone:       leg.phone ?? null,
    firm:        leg.firm ?? null,
    removedBy:   identity || (leg as any).dialer_bursts?.rep_identity || 'unknown',
    reason:      typeof reason === 'string' && reason.trim() ? reason.trim() : null,
  })

  return NextResponse.json({ ok: true })
}
