import { NextRequest, NextResponse } from 'next/server'
import { createClient } from '@supabase/supabase-js'

function supabaseAdmin() {
  return createClient(process.env.NEXT_PUBLIC_SUPABASE_URL!, process.env.SUPABASE_SERVICE_ROLE_KEY!)
}

/* Park a rep in their own conference with no customer dialled yet.

   Calling all 5 at once needs the rep sitting in a conference before any
   lead is dialled — a winning leg gets redirected into it, and there is
   nowhere to redirect it to otherwise. The single-call flow only ever
   creates a conference alongside a customer dial; this is the same
   `dialer_active_sessions` row that flow writes, just without a
   customer_call_sid, so /api/dialer/call/end tears it down the same way. */
export async function POST(req: NextRequest) {
  const { identity } = await req.json().catch(() => ({} as any))
  if (!identity) return NextResponse.json({ error: 'identity required' }, { status: 400 })

  const db      = supabaseAdmin()
  const confName = `conf-${identity}-${Date.now()}`
  const now      = new Date().toISOString()

  await db.from('dialer_active_sessions').upsert({
    rep_identity:      identity,
    conference_name:   confName,
    customer_call_sid: null,
    customer_phone:    null,
    contact_id:        '',
    contact_name:       '',
    firm:              '',
    campaign:          '',
    started_at:        now,
  }, { onConflict: 'rep_identity' })

  return NextResponse.json({ confName })
}
