import { NextRequest, NextResponse } from 'next/server'
import twilio from 'twilio'
import { createClient } from '@supabase/supabase-js'
import { alertOverflow } from '@/app/dialer/_lib/burst-slack'

const VoiceResponse = twilio.twiml.VoiceResponse

/* Where an answered lead waits while the rep decides whether to open them.

   Twilio re-fetches this on every redirect, so it doubles as the clock: a
   leg that nobody opens within MAX_WAIT_MS has waited too long for a
   person who already said hello, and gets the same apology an unstaffed
   overflow always got — just reached by a timeout instead of a second
   ringing phone. */

const MAX_WAIT_MS = 25_000
const POLL_MS     = 4_000

function supabaseAdmin() {
  return createClient(process.env.NEXT_PUBLIC_SUPABASE_URL!, process.env.SUPABASE_SERVICE_ROLE_KEY!)
}

function baseUrl() {
  if (process.env.NEXT_PUBLIC_BASE_URL) return process.env.NEXT_PUBLIC_BASE_URL.trim()
  if (process.env.VERCEL_URL) return `https://${process.env.VERCEL_URL.trim()}`
  return 'https://acutely-pronto-unloved.ngrok-free.dev'
}

export async function POST(req: NextRequest) {
  const legId = req.nextUrl.searchParams.get('LegId') || ''
  const seen  = req.nextUrl.searchParams.get('seen') === '1'
  const db    = supabaseAdmin()
  const vr    = new VoiceResponse()

  const { data: leg } = await db.from('dialer_burst_legs')
    .select('id, call_sid, outcome, answered_at, contact_name, phone, firm, burst_id, dialer_bursts(rep_identity)')
    .eq('id', legId).maybeSingle()

  /* Already moved on — bridged by the rep, removed, or cancelled because a
     sibling won. Whichever Twilio REST call did that already replaced this
     call's TwiML; this response will not even be used if that race lost,
     but there is nothing left for it to do either way. */
  if (!leg || leg.outcome !== 'answered') {
    vr.hangup()
    return new NextResponse(vr.toString(), { headers: { 'Content-Type': 'text/xml' } })
  }

  const waitedMs = leg.answered_at ? Date.now() - Date.parse(leg.answered_at) : 0
  if (waitedMs >= MAX_WAIT_MS) {
    vr.say({ voice: 'alice' },
      'Hello, this is the intake team returning your request. We are sorry to have missed you — ' +
      'we will call you right back shortly. Thank you.')
    vr.hangup()
    await db.from('dialer_burst_legs')
      .update({ outcome: 'overflow', resolved_at: new Date().toISOString() })
      .eq('id', legId).eq('outcome', 'answered')
    alertOverflow({
      contactName: leg.contact_name ?? null,
      phone:       leg.phone ?? null,
      firm:        leg.firm ?? null,
      dialedBy:    (leg as any).dialer_bursts?.rep_identity ?? 'unknown',
      routedTo:    null,
      burstId:     leg.burst_id,
      reason:      'timeout',
    })
    return new NextResponse(vr.toString(), { headers: { 'Content-Type': 'text/xml' } })
  }

  if (!seen) vr.say({ voice: 'alice' }, 'Hi, this is Case Bridge — please hold just one moment.')
  vr.pause({ length: Math.ceil(POLL_MS / 1000) })
  const redirectUrl = new URL(`${baseUrl()}/api/dialer/twiml/burst-hold`)
  redirectUrl.searchParams.set('LegId', legId)
  redirectUrl.searchParams.set('seen', '1')
  vr.redirect({ method: 'POST' }, redirectUrl.toString())

  return new NextResponse(vr.toString(), { headers: { 'Content-Type': 'text/xml' } })
}
