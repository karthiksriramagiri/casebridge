import { NextRequest, NextResponse } from 'next/server'
import { createClient } from '@supabase/supabase-js'

function supabaseAdmin() {
  return createClient(process.env.NEXT_PUBLIC_SUPABASE_URL!, process.env.SUPABASE_SERVICE_ROLE_KEY!)
}

/* Leg lifecycle, for the legs AMD never gets to judge.

   A leg that rings out or is rejected produces no AMD verdict at all, so
   without this the row would sit at `pending` for ever and the burst would
   never look finished. */
export async function POST(req: NextRequest) {
  const body = new URLSearchParams(await req.text())
  const callSid = body.get('CallSid') || ''
  const status  = body.get('CallStatus') || ''
  if (!callSid) return new NextResponse(null, { status: 204 })

  const db = supabaseAdmin()

  if (['no-answer', 'busy', 'failed', 'canceled'].includes(status)) {
    await db.from('dialer_burst_legs')
      .update({ outcome: status === 'canceled' ? 'canceled' : 'no_answer', resolved_at: new Date().toISOString() })
      .eq('call_sid', callSid)
      .eq('outcome', 'pending')
  }
  return new NextResponse(null, { status: 204 })
}
