import { NextRequest, NextResponse } from 'next/server'
import twilio from 'twilio'
import { createClient } from '@supabase/supabase-js'
import { alertOverflow } from '@/app/dialer/_lib/burst-slack'

/* The race, decided.

   Twilio posts one verdict per leg. Three outcomes:

     machine / fax   hang the leg up. Nobody is told; no rep was involved.
     human, first    claim the burst and redirect this leg into the rep's
                     conference, then cancel every other leg still ringing.
     human, second   an overflow — a real person answered and the rep is
                     already taken. Find another free rep, and tell the
                     floor either way.

   The claim is a single conditional UPDATE. Two humans answering in the
   same millisecond both run it; Postgres serialises them and exactly one
   sees a row come back. That is the whole concurrency design — there is no
   lock to forget to release and no window where both legs think they won. */

function supabaseAdmin() {
  return createClient(process.env.NEXT_PUBLIC_SUPABASE_URL!, process.env.SUPABASE_SERVICE_ROLE_KEY!)
}

const PRESENCE_STALE_MS = 2 * 60 * 1000

export async function POST(req: NextRequest) {
  const body       = new URLSearchParams(await req.text())
  const callSid    = body.get('CallSid') || ''
  const answeredBy = body.get('AnsweredBy') || ''
  const burstId    = req.nextUrl.searchParams.get('BurstId') || ''

  console.log('[burst:amd]', { burstId, callSid, answeredBy })
  if (!callSid || !answeredBy || !burstId) return new NextResponse(null, { status: 204 })

  const db     = supabaseAdmin()
  const client = twilio(process.env.TWILIO_ACCOUNT_SID!, process.env.TWILIO_AUTH_TOKEN!)
  const now    = new Date().toISOString()

  await db.from('dialer_burst_legs').update({ answered_by: answeredBy }).eq('call_sid', callSid)

  /* `unknown` is AMD giving up, not a verdict of machine. Treated as a
     human, because hanging up on a real person to save a few seconds of a
     rep's time is the wrong way round. */
  const isMachine = answeredBy.startsWith('machine') || answeredBy === 'fax'

  if (isMachine) {
    await client.calls(callSid).update({ status: 'completed' }).catch(() => {})
    await db.from('dialer_burst_legs')
      .update({ outcome: 'machine', resolved_at: now }).eq('call_sid', callSid)
    return new NextResponse(null, { status: 204 })
  }

  // ── A human. Try to claim the rep. ──────────────────────────────────────
  const { data: won } = await db.from('dialer_bursts')
    .update({ winner_call_sid: callSid, winner_at: now, status: 'connected' })
    .eq('id', burstId)
    .is('winner_call_sid', null)
    .select('id, rep_identity, conference_name')
    .maybeSingle()

  const { data: burst } = await db.from('dialer_bursts')
    .select('rep_identity, conference_name').eq('id', burstId).maybeSingle()
  const { data: leg } = await db.from('dialer_burst_legs')
    .select('contact_name, phone, firm').eq('call_sid', callSid).maybeSingle()

  if (won) {
    /* Winner: into the rep's conference. endConferenceOnExit is false here
       — the rep's own leg owns the conference, and this one leaving must
       not tear it down underneath them. */
    const vr = new twilio.twiml.VoiceResponse()
    vr.dial().conference({ startConferenceOnEnter: true, endConferenceOnExit: false }, won.conference_name)
    await client.calls(callSid).update({ twiml: vr.toString() }).catch(err =>
      console.error('[burst:amd] bridge failed', callSid, err?.message ?? err))

    await db.from('dialer_burst_legs')
      .update({ outcome: 'bridged', resolved_at: now }).eq('call_sid', callSid)

    /* Everything else still ringing is released. A leg that has already
       been judged keeps its own outcome — this only cancels the undecided. */
    const { data: siblings } = await db.from('dialer_burst_legs')
      .select('call_sid').eq('burst_id', burstId).eq('outcome', 'pending').neq('call_sid', callSid)
    await Promise.all((siblings ?? []).map(async s => {
      if (!s.call_sid) return
      await client.calls(s.call_sid).update({ status: 'completed' }).catch(() => {})
      await db.from('dialer_burst_legs')
        .update({ outcome: 'canceled', resolved_at: now }).eq('call_sid', s.call_sid)
    }))

    return new NextResponse(null, { status: 204 })
  }

  // ── Lost the race: a second human on the same burst. ────────────────────

  /* A free rep, if there is one. Present means READY with a heartbeat
     inside two minutes — the same rule the queue and the live floor use,
     so all three agree on who is actually here. */
  const [{ data: statuses }, { data: users }, { data: sessions }] = await Promise.all([
    db.from('dialer_rep_status').select('rep_identity, status, updated_at'),
    db.from('dialer_users').select('twilio_identity, role, active'),
    db.from('dialer_active_sessions').select('rep_identity, conference_name'),
  ])
  const busy = new Set((sessions ?? []).map((s: any) => s.rep_identity))
  const free = (users ?? [])
    .filter((u: any) => u.role === 'REP' && u.active && u.twilio_identity !== burst?.rep_identity)
    .map((u: any) => ({ id: u.twilio_identity, st: (statuses ?? []).find((s: any) => s.rep_identity === u.twilio_identity) }))
    .filter(r => r.st && r.st.status === 'READY'
      && Date.now() - Date.parse(r.st.updated_at) <= PRESENCE_STALE_MS
      && !busy.has(r.id))

  const taker = free[0]?.id ?? null

  if (taker) {
    const conf = (sessions ?? []).find((s: any) => s.rep_identity === taker)?.conference_name
    if (conf) {
      const vr = new twilio.twiml.VoiceResponse()
      vr.dial().conference({ startConferenceOnEnter: true, endConferenceOnExit: false }, conf)
      await client.calls(callSid).update({ twiml: vr.toString() }).catch(() => {})
    }
  } else {
    /* Nobody free. This is an abandoned call in the sense the TSR counts,
       so the person hears who called and how to reach us rather than a
       click. Recorded as `overflow` — that column is the abandonment rate. */
    const vr = new twilio.twiml.VoiceResponse()
    vr.say({ voice: 'alice' },
      'Hello, this is the intake team returning your request. We are sorry to have missed you — ' +
      'we will call you right back shortly. Thank you.')
    vr.hangup()
    await client.calls(callSid).update({ twiml: vr.toString() }).catch(() => {})
  }

  await db.from('dialer_burst_legs')
    .update({ outcome: 'overflow', resolved_at: now }).eq('call_sid', callSid)
  await db.from('dialer_bursts')
    .update({ human_count: 2 }).eq('id', burstId)

  alertOverflow({
    contactName: leg?.contact_name ?? null,
    phone:       leg?.phone ?? null,
    firm:        leg?.firm ?? null,
    dialedBy:    burst?.rep_identity ?? 'unknown',
    routedTo:    taker,
    burstId,
  })

  return new NextResponse(null, { status: 204 })
}
