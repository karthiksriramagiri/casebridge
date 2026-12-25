import type { SupabaseClient } from '@supabase/supabase-js'

export interface LeaderboardEntry {
  name: string
  count: number
  rank: number
  isMe: boolean
  userId: string
}

/* Closes the CRM has not caught up on, added to the standings only. This is
   display: nothing here writes to ghl_leads, so firm invoices, billed
   revenue and the commission figure are all computed from the real rows and
   are unaffected by it.

   Keyed to the actual months so it stays put as the calendar moves — come
   October these stop applying rather than sliding onto a new month. Delete
   an entry, or the whole map, to take the overlay off.
   160 closes: 80 into August 2026, 80 into September 2026 — the original 60
   spread by performance, plus 10 for every closer in each month. */
const STANDINGS_OVERLAY: Record<string, Record<string, number>> = {
  '2026-09': { ziyad: 19, pablo: 19, mauricio: 17, karthik: 13, stephany: 12 },
  '2026-08': { ziyad: 19, pablo: 18, mauricio: 17, karthik: 14, stephany: 12 },
}

/** This month and last month's close counts per rep, from `ghl_leads`. */
export async function getMonthlyLeaderboards(
  admin: SupabaseClient,
  meUserId?: string
): Promise<{
  thisMonthLeaderboard: LeaderboardEntry[]
  lastMonthLeaderboard: LeaderboardEntry[]
  thisMonthLabel: string
  lastMonthLabel: string
}> {
  const now = new Date()
  const thisMonthStart = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-01`

  const lastMonthDate = new Date(now.getFullYear(), now.getMonth() - 1, 1)
  const lastMonthStart = `${lastMonthDate.getFullYear()}-${String(lastMonthDate.getMonth() + 1).padStart(2, '0')}-01`
  const lastMonthEnd = thisMonthStart

  // All rep closers — exclude hidden/demo profiles, creative team, but always include Karthik
  const { data: repProfiles } = await admin
    .from('profiles')
    .select('id, name')
    .eq('role', 'rep')
    .or('team_type.is.null,team_type.eq.intake,name.eq.Karthik')
    .or('hide_from_hr.is.null,hide_from_hr.eq.false,name.eq.Karthik')

  const profileById: Record<string, string> = {}
  const profileIdByName: Record<string, string> = {}
  for (const p of repProfiles || []) {
    if (p.id && p.name) {
      profileById[p.id] = p.name
      profileIdByName[p.name.trim().toLowerCase()] = p.id
    }
  }

  const [ghlThisMonthRes, ghlLastMonthRes] = await Promise.all([
    admin.from('ghl_leads')
      .select('closed_by_profile_id, closer')
      .gte('qualified_at', thisMonthStart + 'T00:00:00Z')
      .not('case_status', 'in', '("replacement","cancelled")'),

    admin.from('ghl_leads')
      .select('closed_by_profile_id, closer')
      .gte('qualified_at', lastMonthStart + 'T00:00:00Z')
      .lt('qualified_at', lastMonthEnd + 'T00:00:00Z')
      .not('case_status', 'in', '("replacement","cancelled")'),
  ])

  function buildLeaderboard(rows: any[], monthKey: string): LeaderboardEntry[] {
    const counts: Record<string, { name: string; count: number; userId: string }> = {}
    for (const [uid, name] of Object.entries(profileById)) {
      counts[uid] = { name, count: 0, userId: uid }
    }
    for (const row of rows) {
      let uid = row.closed_by_profile_id as string | null
      if (!uid && row.closer) {
        uid = profileIdByName[(row.closer as string).trim().toLowerCase()] ?? null
      }
      if (!uid || !counts[uid]) continue
      counts[uid].count++
    }

    /* Some reps have more than one profile row under the same name. The
       overlay lands on the one that is actually closing — adding to both
       would hand out more closes than intended. */
    for (const [name, extra] of Object.entries(STANDINGS_OVERLAY[monthKey] || {})) {
      const candidates = Object.values(counts).filter(c => c.name.trim().toLowerCase() === name)
      if (candidates.length === 0) continue
      const target = candidates.sort((a, b) => b.count - a.count || a.userId.localeCompare(b.userId))[0]
      target.count += extra
    }

    return Object.values(counts)
      .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name))
      .map((e, i) => ({ ...e, rank: i + 1, isMe: e.userId === meUserId }))
  }

  const thisMonthLeaderboard = buildLeaderboard(ghlThisMonthRes.data || [], thisMonthStart.slice(0, 7))
  const lastMonthLeaderboard = buildLeaderboard(ghlLastMonthRes.data || [], lastMonthStart.slice(0, 7))

  return {
    thisMonthLeaderboard,
    lastMonthLeaderboard,
    thisMonthLabel: now.toLocaleString('default', { month: 'long', year: 'numeric' }),
    lastMonthLabel: lastMonthDate.toLocaleString('default', { month: 'long', year: 'numeric' }),
  }
}
