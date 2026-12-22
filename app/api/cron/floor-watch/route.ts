import { NextRequest, NextResponse } from 'next/server'
import { createClient } from '@supabase/supabase-js'
import { readFloor } from '@/app/dialer/_lib/floor-watch'
import { nudgeText, postAsEmily, inQuietHours } from '@/app/dialer/_lib/emily'

/* Emily's round.

   Runs every five minutes. The checking is plain SQL plus one GHL read —
   no model call — because "has this rep dialled in ten minutes" is a
   WHERE clause, and paying a model to evaluate it every five minutes
   would cost more per month than every question anybody asks her.

   She only speaks when something is both true and new. */

const COOLDOWN_MS = 30 * 60 * 1000

function db() {
  return createClient(process.env.NEXT_PUBLIC_SUPABASE_URL!, process.env.SUPABASE_SERVICE_ROLE_KEY!)
}

export const dynamic = 'force-dynamic'
export const maxDuration = 60

export async function GET(req: NextRequest) {
  const auth   = req.headers.get('authorization')
  const secret = req.nextUrl.searchParams.get('secret')
  if (auth !== `Bearer ${process.env.CRON_SECRET}` && secret !== process.env.CRON_SECRET) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  }
  const dryRun = req.nextUrl.searchParams.get('dry') === '1'

  const sb  = db()
  const now = Date.now()

  /* Checked before anything is read. The GHL sweep is the expensive part
     of this route and there is nothing to do with the answer at 3am. */
  if (inQuietHours(now) && !dryRun) {
    return NextResponse.json({ ok: true, skipped: 'quiet hours (12:30am-11am ET)' })
  }

  const { reps, ghlAvailable, unattributedLive } = await readFloor(now)

  /* GHL down means nobody can be excused by a call we cannot see. Checking
     anyway would turn an outage into a round of accusations, so the round
     is skipped and said so. */
  if (!ghlAvailable) {
    return NextResponse.json({ ok: true, skipped: 'GHL unreachable', reps: reps.length })
  }

  const candidates = reps.filter(r => r.needsNudge)
  /* A dry run is for reading the floor, so it reports every rep and why —
     holding that back when somebody happens to be inside the cooldown made
     the one case worth inspecting the one case invisible. */
  if (!candidates.length || dryRun) {
    if (!candidates.length) {
      return NextResponse.json({ ok: true, checked: reps.length, nudged: 0, unattributedLive, reps })
    }
  }

  /* One message per rep per half hour. Without this a rep away for an hour
     collects twelve tags and the channel learns to ignore her. */
  const since = new Date(now - COOLDOWN_MS).toISOString()
  const { data: recent } = await sb.from('dialer_floor_nudges')
    .select('rep_name').gte('sent_at', since)
  const cooling = new Set((recent ?? []).map((r: any) => String(r.rep_name).toLowerCase()))

  const sent: string[] = []
  const held: string[] = []

  for (const rep of candidates) {
    if (cooling.has(rep.name.toLowerCase())) { held.push(rep.name); continue }
    const text = nudgeText(rep)
    if (dryRun) { sent.push(`${rep.name}: ${text}`); continue }

    const res = await postAsEmily(text)
    if (!res.ok) {
      console.error('[floor-watch] slack post failed', rep.name, res.error)
      continue
    }
    await sb.from('dialer_floor_nudges').insert({
      rep_name:      rep.name,
      slack_user_id: rep.slackUserId,
      reason:        rep.reason,
      idle_minutes:  rep.idleMs === null ? null : Math.floor(rep.idleMs / 60000),
      slack_ts:      res.ts ?? null,
    })
    sent.push(rep.name)
  }

  return NextResponse.json({
    ok: true, checked: reps.length, nudged: sent.length, sent,
    heldByCooldown: held, unattributedLive, dryRun,
    ...(dryRun ? { reps } : {}),
  })
}
