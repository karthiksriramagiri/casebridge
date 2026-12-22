import { NextRequest, NextResponse } from 'next/server'
import { createClient } from '@/lib/supabase/server'
import { createClient as adminClient } from '@supabase/supabase-js'
import { readFloor, MONITORED_REPS } from '@/app/dialer/_lib/floor-watch'

const admin = adminClient(
  process.env.NEXT_PUBLIC_SUPABASE_URL!,
  process.env.SUPABASE_SERVICE_ROLE_KEY!
)

async function requireAdmin() {
  const supabase = await createClient()
  const { data: { session } } = await supabase.auth.getSession()
  const user = session?.user ?? null
  if (!user) return null
  const { data: p } = await supabase.from('profiles').select('role').eq('id', user.id).single()
  return p?.role === 'admin' ? user : null
}

/* What Emily has been doing, and whether she is right.

   The dashboard answers one question that matters more than the counts:
   is she catching real idleness, or is she mostly firing at people who
   were on a call she could not see? The reply rate is the closest
   available proxy — a nudge somebody answers was worth sending; a run of
   nudges nobody answers is a signal she is wrong or being ignored, and
   either way something needs changing. */
export async function GET(req: NextRequest) {
  const user = await requireAdmin()
  if (!user) return NextResponse.json({ error: 'Forbidden' }, { status: 403 })

  const days = Math.min(90, Math.max(1, Number(req.nextUrl.searchParams.get('days')) || 14))
  const since = new Date(Date.now() - days * 86400000).toISOString()

  const [{ data: nudges, error }, floor] = await Promise.all([
    admin.from('dialer_floor_nudges').select('*').gte('sent_at', since).order('sent_at', { ascending: false }),
    readFloor().catch(() => ({ reps: [], ghlAvailable: false })),
  ])

  if (error && /does not exist|schema cache/i.test(error.message)) {
    return NextResponse.json({ setupNeeded: true, migration: 'supabase/migration_floor_watch.sql' })
  }
  if (error) return NextResponse.json({ error: error.message }, { status: 500 })

  const rows = nudges ?? []

  /* Per rep, over the window. `repliedRate` is null rather than 0 when a
     rep has never been nudged — zero would read as "never replies". */
  const byRep = MONITORED_REPS.map(name => {
    const mine = rows.filter(r => String(r.rep_name).toLowerCase() === name)
    const replied = mine.filter(r => r.replied_at).length
    const avgIdle = mine.length
      ? Math.round(mine.reduce((s, r) => s + (r.idle_minutes ?? 0), 0) / mine.length)
      : null
    return {
      name,
      nudges: mine.length,
      replied,
      repliedRate: mine.length ? replied / mine.length : null,
      avgIdleMinutes: avgIdle,
      lastNudgeAt: mine[0]?.sent_at ?? null,
      live: (floor.reps ?? []).find(r => r.name.toLowerCase() === name) ?? null,
    }
  }).sort((a, b) => b.nudges - a.nudges)

  /* When in the day she fires. Buckets by Eastern hour, which is the only
     clock the floor's shift rules are written against. */
  const byHour: Record<number, number> = {}
  for (const r of rows) {
    const h = Number(new Date(r.sent_at).toLocaleString('en-US', { timeZone: 'America/New_York', hour: 'numeric', hour12: false }))
    byHour[h] = (byHour[h] ?? 0) + 1
  }

  return NextResponse.json({
    days,
    ghlAvailable: floor.ghlAvailable,
    total: rows.length,
    replied: rows.filter(r => r.replied_at).length,
    byRep,
    byHour,
    recent: rows.slice(0, 50),
    live: floor.reps ?? [],
  })
}
