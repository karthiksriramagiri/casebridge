import { NextRequest, NextResponse } from 'next/server'
import twilio from 'twilio'
import { createClient } from '@supabase/supabase-js'

function supabaseAdmin() {
  return createClient(process.env.NEXT_PUBLIC_SUPABASE_URL!, process.env.SUPABASE_SERVICE_ROLE_KEY!)
}

/* What a rep's browser has to rebuild after a refresh or a reopened tab.

   The only record of "I am on a call" used to live in this page's own React
   state — a Twilio Device Call object held in a ref. Refresh the tab and
   that object is gone, but nothing server-side knew to care: the Twilio
   conference the rep's old browser leg was holding open (endConferenceOnExit
   on the 'rep' leg) is destroyed the moment that leg disconnects, yet any
   lead already bridged into it, or still on hold waiting for the rep to
   open them, has no idea the rep's tab reloaded. This is what the new tab
   reads on mount to rejoin that same conference instead of orphaning it.

   dialer_active_sessions is a row that gets written once and only cleared
   by a clean hang-up — a rep who closed the tab mid-burst, or whose dev
   server restarted under them, leaves it behind pointing at a conference
   that ended minutes or hours ago. Trusting it blindly rejoins a dead
   conference: the Device connects fine (Twilio happily creates a brand
   new, empty conference under that same old name), the UI reports
   "Connected" from the stale database row, and the rep hears silence
   because there is nobody actually in it. So this checks with Twilio
   first — a conference name with no in-progress conference behind it is
   garbage, not a call to rejoin, and gets cleared here instead of handed
   back as real. */
export async function GET(req: NextRequest) {
  const identity = req.nextUrl.searchParams.get('identity') ?? ''
  if (!identity) return NextResponse.json({ active: null })

  const db = supabaseAdmin()

  const { data: session } = await db.from('dialer_active_sessions')
    .select('*').eq('rep_identity', identity).maybeSingle()
  if (!session) return NextResponse.json({ active: null })

  const client = twilio(process.env.TWILIO_ACCOUNT_SID!, process.env.TWILIO_AUTH_TOKEN!)
  const live = await client.conferences.list({
    friendlyName: session.conference_name, status: 'in-progress', limit: 1,
  }).catch(() => [] as any[])

  if (live.length === 0) {
    await cleanupStale(db, client, identity, session.conference_name)
    return NextResponse.json({ active: null })
  }

  // A normal single-call session already has everything needed to restore it.
  if (session.contact_id) {
    return NextResponse.json({
      active: {
        confName: session.conference_name,
        lead: {
          contactId: session.contact_id,
          name:      session.contact_name,
          phone:     session.customer_phone,
          firm:      session.firm,
        },
      },
    })
  }

  // A "call all at once" park — rebuild from whichever lane is bridged, if any.
  const { data: burst } = await db.from('dialer_bursts')
    .select('id').eq('rep_identity', identity)
    .order('created_at', { ascending: false }).limit(1).maybeSingle()

  const { data: bridgedLeg } = burst
    ? await db.from('dialer_burst_legs')
        .select('attempt_id, contact_id, contact_name, phone, firm, call_sid')
        .eq('burst_id', burst.id).eq('outcome', 'bridged').maybeSingle()
    : { data: null }

  return NextResponse.json({
    active: {
      confName: session.conference_name,
      burstId:  burst?.id ?? null,
      lead: bridgedLeg ? {
        contactId: bridgedLeg.contact_id, name: bridgedLeg.contact_name,
        phone: bridgedLeg.phone, firm: bridgedLeg.firm,
        attemptId: bridgedLeg.attempt_id, callSid: bridgedLeg.call_sid,
      } : null,
    },
  })
}

/* Same cleanup call/end does on a real hang-up — a dead conference means
   whatever burst was running against it is over too, whether or not
   anyone ever clicked a button to say so. */
async function cleanupStale(
  db: ReturnType<typeof supabaseAdmin>,
  client: twilio.Twilio,
  identity: string,
  confName: string,
) {
  const { data: burst } = await db.from('dialer_bursts')
    .select('id').eq('rep_identity', identity).eq('conference_name', confName)
    .order('created_at', { ascending: false }).limit(1).maybeSingle()

  if (burst) {
    const { data: openLegs } = await db.from('dialer_burst_legs')
      .select('call_sid').eq('burst_id', burst.id).in('outcome', ['pending', 'answered'])
    await Promise.all((openLegs ?? []).map(async l => {
      if (!l.call_sid) return
      await client.calls(l.call_sid).update({ status: 'completed' }).catch(() => {})
    }))
    await db.from('dialer_burst_legs')
      .update({ outcome: 'canceled', resolved_at: new Date().toISOString() })
      .eq('burst_id', burst.id).in('outcome', ['pending', 'answered'])
    await db.from('dialer_bursts')
      .update({ status: 'done', ended_at: new Date().toISOString() }).eq('id', burst.id)
  }

  await db.from('dialer_active_sessions').delete().eq('rep_identity', identity)
}
