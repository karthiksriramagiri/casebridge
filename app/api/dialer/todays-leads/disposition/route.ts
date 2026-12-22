import { NextRequest, NextResponse } from 'next/server'
import { createClient } from '@supabase/supabase-js'
import { applyDisposition } from '@/app/dialer/_lib/queue-engine'

/* Wrapping up a call made from the Today's Leads board.

   Two things have to happen and they are separate. The call record needs
   its outcome, which is what reports read. And where the lead is also held
   as a queue attempt, the queue needs to be told — otherwise the board
   works a lead, the queue never hears about it, and the lead is handed to
   another rep an hour later as though nothing happened.

   The queue half is best-effort. A disposition that reached the call record
   but not the engine is still worth keeping; losing both because the
   attempt row had already been closed by somebody else is not. */

function db() {
  return createClient(process.env.NEXT_PUBLIC_SUPABASE_URL!, process.env.SUPABASE_SERVICE_ROLE_KEY!)
}

export async function POST(req: NextRequest) {
  const body = await req.json().catch(() => ({} as any))
  const {
    contactId, disposition, repIdentity, callSid,
    callDuration, attemptId, callbackAt, callbackContext, firm, nqReason,
  } = body

  if (!contactId || !disposition || !repIdentity) {
    return NextResponse.json({ error: 'contactId, disposition and repIdentity are required' }, { status: 400 })
  }

  const sb = db()

  /* Stamp the call record. By sid when we have one; otherwise the rep's
     most recent call to this contact, which is the one just finished. */
  let callErr: string | null = null
  let sid: string | null = callSid ?? null
  if (!sid) {
    const { data: recent } = await sb.from('dialer_calls')
      .select('call_sid')
      .eq('contact_id', contactId)
      .eq('rep_identity', repIdentity)
      .order('started_at', { ascending: false })
      .limit(1)
    sid = recent?.[0]?.call_sid ?? null
  }
  if (sid) {
    const { error } = await sb.from('dialer_calls').update({ disposition }).eq('call_sid', sid)
    callErr = error?.message ?? null
  }

  let queueApplied = false
  if (attemptId) {
    try {
      await applyDisposition(attemptId, disposition, {
        repIdentity,
        callDuration: callDuration ?? 0,
        callbackAt,
        callbackContext,
        callSid: sid ?? undefined,
        firm,
        nqReason,
      })
      queueApplied = true
    } catch (err) {
      console.error('[todays-leads:disposition] queue engine rejected', err)
    }
  }

  return NextResponse.json({ ok: true, queueApplied, callErr })
}
