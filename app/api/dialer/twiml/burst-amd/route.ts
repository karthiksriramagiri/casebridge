import { NextRequest, NextResponse } from 'next/server'
import twilio from 'twilio'
import { createClient } from '@supabase/supabase-js'

/* The AMD verdict.

   Twilio posts one of these per leg. Two outcomes:

     machine / fax   hang the leg up. Nobody is told; no rep was involved.
     human           put the lead on hold and tell the rep's screen this
                     lane answered — the rep picks which lane to open, this
                     route does not decide for them.

   It used to auto-bridge the first human and cancel every other leg before
   the rep had seen any of them, which is exactly backwards for "call all
   at once and let me pick up whichever one I want" — the rep could not
   open a conversation that had already been handed to someone else or hung
   up by the time they looked at the screen. Bridging only happens now from
   /api/dialer/burst/open-leg, on the rep's own click. */

function supabaseAdmin() {
  return createClient(process.env.NEXT_PUBLIC_SUPABASE_URL!, process.env.SUPABASE_SERVICE_ROLE_KEY!)
}

function baseUrl() {
  if (process.env.NEXT_PUBLIC_BASE_URL) return process.env.NEXT_PUBLIC_BASE_URL.trim()
  if (process.env.VERCEL_URL) return `https://${process.env.VERCEL_URL.trim()}`
  return 'https://acutely-pronto-unloved.ngrok-free.dev'
}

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

  // ── A human. Hold them and let the rep decide. ──────────────────────────
  const { data: leg } = await db.from('dialer_burst_legs')
    .update({ outcome: 'answered', answered_at: now })
    .eq('call_sid', callSid).eq('outcome', 'pending')
    .select('id').maybeSingle()

  if (!leg) return new NextResponse(null, { status: 204 }) // already resolved some other way

  const holdUrl = new URL(`${baseUrl()}/api/dialer/twiml/burst-hold`)
  holdUrl.searchParams.set('LegId', leg.id)
  await client.calls(callSid).update({ url: holdUrl.toString(), method: 'POST' }).catch(err =>
    console.error('[burst:amd] hold redirect failed', callSid, err?.message ?? err))

  return new NextResponse(null, { status: 204 })
}
