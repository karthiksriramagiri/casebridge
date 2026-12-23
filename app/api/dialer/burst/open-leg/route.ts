import { NextRequest, NextResponse } from 'next/server'
import twilio from 'twilio'
import { createClient } from '@supabase/supabase-js'
import { claimForCall } from '@/app/dialer/_lib/queue-engine'
import { alertOverflow } from '@/app/dialer/_lib/burst-slack'

/* The rep picking which answered lane to actually talk to.

   Everything up to here just watches: five calls ring, AMD screens out
   voicemail, a human answers and waits on hold. Nothing bridges until the
   rep clicks a specific lane — this is that click. It redirects exactly
   the leg they chose into their conference and clears every other lane
   that was still ringing or waiting, because the rep can only be on one
   call. */

function supabaseAdmin() {
  return createClient(process.env.NEXT_PUBLIC_SUPABASE_URL!, process.env.SUPABASE_SERVICE_ROLE_KEY!)
}

export async function POST(req: NextRequest) {
  const { legId, identity } = await req.json().catch(() => ({} as any))
  if (!legId || !identity) return NextResponse.json({ error: 'legId and identity required' }, { status: 400 })

  const db = supabaseAdmin()
  const now = new Date().toISOString()

  const { data: leg } = await db.from('dialer_burst_legs')
    .select('*, dialer_bursts(id, rep_identity, conference_name, winner_call_sid)')
    .eq('id', legId).maybeSingle()
  const burst = (leg as any)?.dialer_bursts
  if (!leg || !burst) return NextResponse.json({ error: 'No such leg' }, { status: 404 })
  if (burst.rep_identity !== identity) return NextResponse.json({ error: 'Not your call' }, { status: 403 })
  /* Every lane in a burst shares one conference — the rep's own. Bridging
     a second lane into it while the first is still live would not switch
     the rep's call, it would add a second lead to the same conversation.
     Hang up the current one first. */
  if (burst.winner_call_sid) {
    return NextResponse.json({ error: 'You are already connected to another lead — hang up first.' }, { status: 409 })
  }

  /* Single-claim, same pattern as the old auto-bridge: one conditional
     UPDATE WHERE outcome = 'answered'. If the lead hung up while on hold
     or another request for this same click already landed, this matches
     nothing and the rep is told rather than being bridged to a dead
     call. */
  const { data: claimed } = await db.from('dialer_burst_legs')
    .update({ outcome: 'bridged', resolved_at: now })
    .eq('id', legId).eq('outcome', 'answered')
    .select('id').maybeSingle()
  if (!claimed) return NextResponse.json({ error: 'That lead is no longer available' }, { status: 409 })

  const client = twilio(process.env.TWILIO_ACCOUNT_SID!, process.env.TWILIO_AUTH_TOKEN!)
  const vr = new twilio.twiml.VoiceResponse()
  vr.dial().conference({ startConferenceOnEnter: true, endConferenceOnExit: false }, burst.conference_name)
  await client.calls(leg.call_sid).update({ twiml: vr.toString() }).catch(err =>
    console.error('[burst:open-leg] bridge failed', leg.call_sid, err?.message ?? err))

  await db.from('dialer_bursts').update({ winner_call_sid: leg.call_sid, winner_at: now, status: 'connected' })
    .eq('id', burst.id).is('winner_call_sid', null)

  if (leg.attempt_id) {
    const ok = await claimForCall(leg.attempt_id, identity).catch(() => false)
    if (!ok) console.warn('[burst:open-leg] could not claim attempt %s for %s', leg.attempt_id, identity)
  }

  /* Everyone else: still ringing gets hung up outright; already answered
     and waiting gets the same apology an unopened overflow gets, because
     from that lead's side nothing is different — somebody answered the
     phone and nobody came to talk. */
  const { data: siblings } = await db.from('dialer_burst_legs')
    .select('id, call_sid, outcome, contact_name, phone, firm')
    .eq('burst_id', burst.id).in('outcome', ['pending', 'answered']).neq('id', legId)

  await Promise.all((siblings ?? []).map(async s => {
    if (!s.call_sid) return
    if (s.outcome === 'answered') {
      const apology = new twilio.twiml.VoiceResponse()
      apology.say({ voice: 'alice' },
        'Hello, this is the intake team returning your request. We are sorry to have missed you — ' +
        'we will call you right back shortly. Thank you.')
      apology.hangup()
      await client.calls(s.call_sid).update({ twiml: apology.toString() }).catch(() => {})
      await db.from('dialer_burst_legs')
        .update({ outcome: 'overflow', resolved_at: now }).eq('id', s.id)
      alertOverflow({
        contactName: s.contact_name ?? null, phone: s.phone ?? null, firm: s.firm ?? null,
        dialedBy: identity, routedTo: null, burstId: burst.id, reason: 'second_human',
      })
    } else {
      await client.calls(s.call_sid).update({ status: 'completed' }).catch(() => {})
    }
  }))
  await db.from('dialer_burst_legs')
    .update({ outcome: 'canceled', resolved_at: now })
    .eq('burst_id', burst.id).eq('outcome', 'pending').neq('id', legId)

  return NextResponse.json({
    ok: true,
    lead: {
      contactId: leg.contact_id, name: leg.contact_name, phone: leg.phone,
      firm: leg.firm, attemptId: leg.attempt_id, callSid: leg.call_sid,
    },
  })
}
