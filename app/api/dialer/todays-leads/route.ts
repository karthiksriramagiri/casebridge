import { NextRequest, NextResponse } from 'next/server'
import { createClient } from '@supabase/supabase-js'
import { freshLeads, ghlLiveCalls, MAX_DAY_OFFSET } from '@/app/dialer/_lib/todays-leads'
import { getNumberPool, poolSize, TODAYS_LEADS_POOL } from '@/app/dialer/_lib/number-pool'

/* The board behind the Today's Leads tab.

   Two things are merged here: the day's arrivals from GHL, and what the
   floor is doing with them right now. The second is what makes a shared
   list workable — without it two reps work down the same order and meet on
   the same lead within a minute. */

export const dynamic = 'force-dynamic'

function db() {
  return createClient(process.env.NEXT_PUBLIC_SUPABASE_URL!, process.env.SUPABASE_SERVICE_ROLE_KEY!)
}

/* Twilio states that mean a call is still up. `queued` and `initiated` are
   included deliberately: the gap between pressing call and the phone
   ringing is exactly when a second rep would pick the same lead. */
const ACTIVE = ['queued', 'initiated', 'ringing', 'in-progress']

/** How far back a finished call is still worth showing on the row. */
const RECENT_MS = 6 * 60 * 60 * 1000

export async function GET(req: NextRequest) {
  const offset = Math.max(0, Math.min(MAX_DAY_OFFSET, Number(req.nextUrl.searchParams.get('day')) || 0))
  const now = Date.now()

  let leads, window, cached
  try {
    ({ leads, window, cached } = await freshLeads(offset, now))
  } catch (err) {
    console.error('[todays-leads] sweep failed', err)
    return NextResponse.json({ error: 'Could not load leads from GHL' }, { status: 502 })
  }

  const sb = db()

  /* Drop leads that have been taken out of calling.

     The board builds its list from GHL, which knows nothing about a rep
     removing a lead or a number opting out — so removed leads kept
     appearing and every rep who worked the list hit the same refusals at
     dial time. It is a shared list, so one removed lead is not one rep's
     problem; it is everybody's. */
  const allIds = leads.map(l => l.contactId)
  const suppressed = new Set(
    (allIds.length === 0 ? [] : (await sb.from('dialer_lead_state')
      .select('contact_id')
      .eq('suppressed', true)
      .in('contact_id', allIds)
    ).data ?? []).map((r: any) => String(r.contact_id)),
  )
  const removedCount = suppressed.size
  leads = leads.filter(l => !suppressed.has(l.contactId))

  const ids = leads.map(l => l.contactId)

  /* Calls on these contacts, live or recent. Scoped to the ids on the board
     so a busy floor's other traffic is not fetched. */
  const calls = ids.length === 0 ? [] : (await sb.from('dialer_calls')
    .select('contact_id, rep_identity, call_status, started_at, ended_at, disposition, duration')
    .in('contact_id', ids)
    .gte('started_at', new Date(now - RECENT_MS).toISOString())
    .order('started_at', { ascending: false })
  ).data ?? []

  /* GHL calls in flight on these same contacts. Fetched alongside the
     dialer's own, because a rep working a row from GHL is just as much a
     reason not to dial it. */
  const ghlLive = await ghlLiveCalls(ids, now)

  const live = new Map<string, { rep: string; since: string }>()
  const last = new Map<string, { rep: string; at: string; disposition: string | null; duration: number | null }>()
  for (const c of calls) {
    const id = String(c.contact_id)
    if (ACTIVE.includes(String(c.call_status)) && !live.has(id)) {
      live.set(id, { rep: c.rep_identity, since: c.started_at })
    }
    if (!last.has(id)) {
      last.set(id, {
        rep: c.rep_identity, at: c.started_at,
        disposition: c.disposition ?? null,
        duration: c.duration ?? null,
      })
    }
  }

  /* Leads the main queue has already handed to a rep today. Shown so the
     board does not quietly duplicate work the queue is already doing. */
  const today = new Date(now).toLocaleDateString('en-CA', { timeZone: 'America/New_York' })
  const held = ids.length === 0 ? [] : (await sb.from('dialer_attempts')
    .select('id, contact_id, buffered_for, status')
    .eq('plan_date', today)
    .eq('status', 'buffered')
    .in('contact_id', ids)
  ).data ?? []
  const queued   = new Map(held.map((h: any) => [String(h.contact_id), String(h.buffered_for ?? '')]))
  /* The attempt id, so a disposition taken here can go through the queue
     engine rather than beside it. Without it the lead stays buffered and
     the queue hands it to somebody else after it has already been worked. */
  const attempts = new Map(held.map((h: any) => [String(h.contact_id), String(h.id)]))

  /* A dialer call wins when both exist: it is the more precise signal and
     names the rep by their dialer identity, which is what the board shows
     elsewhere. */
  for (const [contactId, g] of ghlLive) {
    if (!live.has(contactId)) {
      live.set(contactId, { rep: `${g.rep} (GHL)`, since: new Date(g.startedAt).toISOString() })
    }
  }

  const pool = await getNumberPool()
  const dedicated = poolSize(pool, TODAYS_LEADS_POOL)

  return NextResponse.json({
    window: { offset: window.offset, date: window.date, label: window.label },
    cached,
    dedicatedNumbers: dedicated,
    counts: {
      total: leads.length,
      /* Surfaced rather than silently dropped: a day that looks short
         should be explainable without reading the database. */
      removed: removedCount,
      onCall: live.size,
      called: last.size,
    },
    leads: leads.map(l => ({
      ...l,
      liveRep:  live.get(l.contactId)?.rep ?? null,
      liveSince: live.get(l.contactId)?.since ?? null,
      lastCall: last.get(l.contactId) ?? null,
      queuedFor: queued.get(l.contactId) || null,
      attemptId: attempts.get(l.contactId) || null,
    })),
  })
}
