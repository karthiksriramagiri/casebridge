import { NextRequest, NextResponse } from 'next/server'
import { createClient } from '@supabase/supabase-js'

function supabaseAdmin() {
  return createClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.SUPABASE_SERVICE_ROLE_KEY!
  )
}

/* Twilio's answering-machine verdict for one leg.

   AnsweredBy: human | machine_start | machine_end_beep | machine_end_silence
               | machine_end_other | fax | unknown

   This endpoint existed and was never called. The participant was created
   with `asyncAmdStatusCallback`, which belongs to the Calls resource — the
   Conference Participant resource calls it `amdStatusCallback`, Twilio
   ignores parameters it does not recognise, and an `as any` cast kept the
   compiler from saying so. AMD was never requested, so answered_by was
   null on all 94,825 rows. Fixed in call/start/route.ts.

   Why it matters here: 87% of outbound calls are answered by the carrier
   and only 11.5% by a human. Without this verdict a rep is bridged to a
   voicemail greeting nine times out of ten and has to work out for
   themselves that nobody is there. */
export async function POST(req: NextRequest) {
  const rawBody = await req.text()
  const body    = new URLSearchParams(rawBody)
  const q       = req.nextUrl.searchParams

  const callSid     = body.get('CallSid') || ''
  const answeredBy  = body.get('AnsweredBy') || ''
  const contactId   = q.get('ContactId') || ''
  const repIdentity = q.get('RepIdentity') || ''

  console.log('[dialer:amd]', { callSid, answeredBy, contactId, repIdentity })

  if (!callSid || !answeredBy) {
    return new NextResponse(null, { status: 204 })
  }

  const db = supabaseAdmin()

  /* `unknown` is AMD timing out, not a verdict. It is recorded, but it is
     not treated as a machine — hanging up on it would drop live humans
     whose first word came too late. */
  const isMachine = answeredBy.startsWith('machine') || answeredBy === 'fax'

  /* Upsert rather than update. call/start writes the row immediately after
     creating the participant and AMD takes seconds, so the row is normally
     there — but if a retry or a slow write loses that race, an update
     would match nothing and the verdict would be discarded silently, which
     is the failure this endpoint is already recovering from. */
  await db.from('dialer_calls').upsert(
    { call_sid: callSid, answered_by: answeredBy, ...(contactId ? { contact_id: contactId } : {}) },
    { onConflict: 'call_sid' },
  )

  /* The live session, so the rep's screen can react without polling. The
     dialer already subscribes to this row over Supabase realtime.
     `answered_by` is the raw verdict; the UI decides how to present it. */
  if (repIdentity) {
    await db.from('dialer_active_sessions')
      .update({ answered_by: answeredBy })
      .eq('rep_identity', repIdentity)
  }

  /* Deliberately NOT hanging the leg up here.

     Auto-dropping on a machine verdict is the point of AMD and is what the
     burst dialer will need — but on this path a rep is already bridged and
     listening, and AMD returns a wrong `machine` on a live human often
     enough that cutting the line automatically would hang up on real
     people. The verdict is surfaced; ending the call stays a decision
     somebody makes. Revisit when the burst path lands, where no rep is
     attached yet and dropping costs nothing. */
  return new NextResponse(null, { status: 204 })
}
