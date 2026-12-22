import { NextRequest, NextResponse } from 'next/server'
import twilio from 'twilio'
import { createClient } from '@supabase/supabase-js'
import { getNumberPool, assignRandomCallerId } from '@/app/dialer/_lib/number-pool'

/* Dial several leads at once; bridge the first human.

   The rep is already sitting in their own conference — the same one
   /api/dialer/call/start uses — and each lead is dialled as its own Call,
   not as a participant of that conference. That matters: participants can
   hear each other, so five leads dialled into one conference would be a
   party line. Each leg instead holds on ringback until it either wins the
   race and is redirected into the rep's conference, or loses and is hung
   up.

   The race is decided by answering-machine detection, never by who
   answered first. 87% of calls here are answered by the carrier and only
   11.5% by a human, so "first to answer" picks a voicemail roughly six
   times out of seven — and cancels the other four legs, one of which may
   be the person we wanted. */

const MAX_LINES = 5

function supabaseAdmin() {
  return createClient(process.env.NEXT_PUBLIC_SUPABASE_URL!, process.env.SUPABASE_SERVICE_ROLE_KEY!)
}

function baseUrl() {
  if (process.env.NEXT_PUBLIC_BASE_URL) return process.env.NEXT_PUBLIC_BASE_URL.trim()
  if (process.env.VERCEL_URL) return `https://${process.env.VERCEL_URL.trim()}`
  return 'https://acutely-pronto-unloved.ngrok-free.dev'
}

export async function POST(req: NextRequest) {
  const { identity, lines, conferenceName } = await req.json().catch(() => ({} as any))
  if (!identity) return NextResponse.json({ error: 'identity required' }, { status: 400 })

  const want = Math.max(1, Math.min(MAX_LINES, Number(lines) || 3))
  const db   = supabaseAdmin()
  const base = baseUrl()
  const today = new Date().toLocaleDateString('en-CA', { timeZone: 'America/New_York' })

  /* The rep has to be in a conference before anything is dialled — a
     winning leg is redirected into it, and redirecting into a conference
     nobody is sitting in connects the lead to silence. */
  const { data: session } = await db.from('dialer_active_sessions')
    .select('conference_name').eq('rep_identity', identity).maybeSingle()
  const confName = conferenceName || session?.conference_name
  if (!confName) {
    /* A conference only exists while a call is up — dialer_active_sessions
       is written by call/start and cleared by call/end — so an idle rep
       has none, and a winning leg would be redirected into a room with
       nobody in it.

       The real fix is to park a READY rep in a conference for as long as
       they are ready, which is how a predictive dialer is meant to work
       and is a change to the rep's whole call lifecycle rather than to
       this route. Until that exists, say plainly what to do instead of
       blaming the dialer for being closed. */
    return NextResponse.json({
      error: 'Burst needs you on a live call first — the winning lead is bridged into that same call. ' +
             'Dial anyone from your queue, then start the burst while connected.',
    }, { status: 409 })
  }

  /* Only leads already dealt to this rep. The queue decided the order and
     the exclusivity; a burst is a way of working that list faster, not a
     second way of choosing from it. */
  const { data: held } = await db.from('dialer_attempts')
    .select('id, contact_id, contact_name, phone, firm')
    .eq('plan_date', today)
    .eq('status', 'buffered')
    .eq('buffered_for', identity)
    .order('priority', { ascending: false })
    .limit(want)

  const leads = (held ?? []).filter(l => l.phone)
  if (!leads.length) {
    return NextResponse.json({ error: 'No buffered leads to dial.' }, { status: 409 })
  }

  const { data: burst, error: burstErr } = await db.from('dialer_bursts').insert({
    rep_identity: identity,
    conference_name: confName,
    plan_date: today,
    leg_count: leads.length,
  }).select('id').single()
  if (burstErr || !burst) {
    return NextResponse.json({ error: burstErr?.message ?? 'Could not open burst' }, { status: 500 })
  }

  const client = twilio(
    process.env.TWILIO_ACCOUNT_SID!,
    process.env.TWILIO_AUTH_TOKEN!,
  )
  const pool = await getNumberPool()

  const placed: { contactId: string; callSid: string | null; error?: string }[] = []

  await Promise.all(leads.map(async (lead) => {
    const callerId = assignRandomCallerId(pool)
    const amdUrl = new URL(`${base}/api/dialer/twiml/burst-amd`)
    amdUrl.searchParams.set('BurstId', burst.id)
    const statusUrl = new URL(`${base}/api/dialer/twiml/burst-status`)
    statusUrl.searchParams.set('BurstId', burst.id)

    try {
      const call = await client.calls.create({
        to: lead.phone!,
        from: callerId!,
        /* Ringback while AMD decides. The lead has said "hello" and hears
           a couple of seconds of ringing rather than dead air — which is
           the honest cost of screening before bridging. */
        url: `${base}/api/dialer/twiml/burst-leg`,
        method: 'POST',
        statusCallback: statusUrl.toString(),
        statusCallbackEvent: ['initiated', 'ringing', 'answered', 'completed'],
        statusCallbackMethod: 'POST',
        /* 15 seconds, not 30. A lead that has not picked up in four rings
           is not about to, and the leg is holding a line the burst could
           be using. */
        timeout: 15,
        machineDetection: 'Enable',
        asyncAmd: 'true',
        asyncAmdStatusCallback: amdUrl.toString(),
        asyncAmdStatusCallbackMethod: 'POST',
      })

      await db.from('dialer_burst_legs').insert({
        burst_id: burst.id,
        call_sid: call.sid,
        attempt_id: lead.id,
        contact_id: lead.contact_id,
        contact_name: lead.contact_name,
        phone: lead.phone,
        firm: lead.firm,
      })
      placed.push({ contactId: lead.contact_id, callSid: call.sid })
    } catch (err: any) {
      console.error('[burst:start]', lead.phone, err?.message ?? err)
      placed.push({ contactId: lead.contact_id, callSid: null, error: err?.message ?? 'dial failed' })
    }
  }))

  const ok = placed.filter(p => p.callSid).length
  if (!ok) {
    await db.from('dialer_bursts').update({ status: 'done', ended_at: new Date().toISOString() }).eq('id', burst.id)
    return NextResponse.json({ error: 'Every leg failed to dial.', placed }, { status: 502 })
  }

  return NextResponse.json({ burstId: burst.id, conference: confName, placed, lines: ok })
}
