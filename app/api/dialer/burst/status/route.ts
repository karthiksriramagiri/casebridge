import { NextRequest, NextResponse } from 'next/server'
import { createClient } from '@supabase/supabase-js'

function supabaseAdmin() {
  return createClient(process.env.NEXT_PUBLIC_SUPABASE_URL!, process.env.SUPABASE_SERVICE_ROLE_KEY!)
}

/* One burst, as the rep's screen needs it.

   Polled rather than pushed. A burst lives for about twenty seconds and
   its rows change several times a second while AMD is deciding; a short
   poll is simpler than a realtime subscription that has to be torn down
   when the burst ends, and the window is too small for the difference to
   show. */
export async function GET(req: NextRequest) {
  const burstId  = req.nextUrl.searchParams.get('burstId')
  const identity = req.nextUrl.searchParams.get('identity')
  const db = supabaseAdmin()

  let id = burstId
  if (!id && identity) {
    const { data } = await db.from('dialer_bursts')
      .select('id').eq('rep_identity', identity)
      .order('created_at', { ascending: false }).limit(1).maybeSingle()
    id = data?.id ?? null
  }
  if (!id) return NextResponse.json({ burst: null, legs: [] })

  const [{ data: burst }, { data: legs }] = await Promise.all([
    db.from('dialer_bursts').select('*').eq('id', id).maybeSingle(),
    db.from('dialer_burst_legs').select('*').eq('burst_id', id).order('created_at'),
  ])

  return NextResponse.json({ burst, legs: legs ?? [] })
}
