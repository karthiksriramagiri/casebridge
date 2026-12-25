'use client'

import { useState, useEffect } from 'react'
import { createClient } from '@/lib/supabase/client'
import { useRouter } from 'next/navigation'
import Link from 'next/link'
import TeamsShell from '../dashboard/TeamsShell'
import TimeclockWidget from '../dashboard/TimeclockWidget'
import { PageHeader, PageBody, LeaderboardCard, type LeaderboardEntry } from '@/app/teams/_components/shared'

interface HomeData {
  thisMonthLeaderboard: LeaderboardEntry[]
  lastMonthLeaderboard: LeaderboardEntry[]
  monthlyPrize: string | null
  todayScore: { score: number; notes: string | null } | null
  myMonthCloses: number
  allTimeCloses: number
  myRank: number | null
  modules: { total: number; completed: number; remaining: number }
  paycheck: { estimate: number; nextPayDate: string; periodEnd: string }
}

function fmt$(n: number) {
  return '$' + n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })
}

export default function HomePage() {
  const router = useRouter()
  const [profile, setProfile] = useState<{ id: string; name: string; timeclock_enabled: boolean; team_type: string } | null>(null)
  const [data, setData] = useState<HomeData | null>(null)
  const [loading, setLoading] = useState(true)

  useEffect(() => {
    async function load() {
      const supabase = createClient()
      const { data: { user } } = await supabase.auth.getUser()
      if (!user) { router.push('/teams/login'); return }

      const { data: prof } = await supabase
        .from('profiles')
        .select('name, role, nda_signed, timeclock_enabled, team_type')
        .eq('id', user.id)
        .single()

      if (!prof || !prof.nda_signed) { router.push('/teams/onboarding'); return }
      if (prof.role === 'admin') { router.push('/teams/admin'); return }
      if (prof.team_type === 'creative') { router.push('/teams/dashboard'); return }

      setProfile({ id: user.id, name: prof.name, timeclock_enabled: !!prof.timeclock_enabled, team_type: prof.team_type ?? 'intake' })

      const res = await fetch('/api/teams/home')
      if (res.ok) setData(await res.json())
      setLoading(false)
    }
    load()
  }, [])

  const month = new Date().toLocaleString('default', { month: 'long', year: 'numeric' })
  const lastMonth = new Date(new Date().getFullYear(), new Date().getMonth() - 1, 1)
    .toLocaleString('default', { month: 'long', year: 'numeric' })

  if (loading || !profile) {
    return (
      <div className="tc-root min-h-dvh flex items-center justify-center">
        <p className="text-muted-foreground">Loading...</p>
      </div>
    )
  }

  const d = data
  const modulesPct = d && d.modules.total > 0
    ? Math.round((d.modules.completed / d.modules.total) * 100)
    : 0

  return (
      <TeamsShell timeclockEnabled={profile.timeclock_enabled} teamType={profile.team_type}>
      <PageHeader
        title={`Welcome back, ${profile.name}`}
        description={`${month} · your full overview.`}
      />
      <PageBody>

        {/* Clock in first. It is the first thing a rep does and it lived
            two pages away, on Pay and on Timeclock. */}
        {profile.timeclock_enabled && <TimeclockWidget profileId={profile.id} />}

        {/* ── Stat grid ── */}
        <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">

          {/* Closes this month */}
          <div className="bg-card rounded-xl border border-border px-4 py-4">
            <p className="text-xs text-muted-foreground font-medium">Closes This Month</p>
            <p className="text-2xl font-bold text-foreground mt-1">{d?.myMonthCloses ?? 0}</p>
            {d?.myRank && (
              <p className="text-xs text-muted-foreground mt-1">Rank <span className="font-semibold text-foreground/90">#{d.myRank}</span> this month</p>
            )}
          </div>

          {/* All-time */}
          <div className="bg-card rounded-xl border border-border px-4 py-4">
            <p className="text-xs text-muted-foreground font-medium">All-Time Closes</p>
            <p className="text-2xl font-bold text-foreground mt-1">{d?.allTimeCloses ?? 0}</p>
          </div>

          {/* Next paycheck.

              It was a solid blue block in a row of white cards, which made
              it read as an advert rather than a figure. It keeps its
              distinction — the accent tint and a coloured number — without
              shouting over the three tiles beside it. */}
          <div className="rounded-xl border border-primary/25 bg-accent px-4 py-4">
            <p className="text-xs font-medium text-accent-foreground/80">Next Paycheck</p>
            <p className="mt-1 text-2xl font-bold text-accent-foreground">{d ? fmt$(d.paycheck.estimate) : '—'}</p>
            <p className="mt-1 text-xs text-accent-foreground/70">{d?.paycheck.nextPayDate}</p>
          </div>

          {/* Training progress */}
          <div className="bg-card rounded-xl border border-border px-4 py-4">
            <p className="text-xs text-muted-foreground font-medium">Training Progress</p>
            {d ? (
              <>
                <p className="text-2xl font-bold text-foreground mt-1">
                  {d.modules.completed}<span className="text-sm font-normal text-muted-foreground">/{d.modules.total}</span>
                </p>
                <div className="mt-2 h-1.5 bg-muted rounded-full overflow-hidden">
                  <div
                    className={`h-1.5 rounded-full transition-all ${modulesPct === 100 ? 'bg-success' : 'bg-primary'}`}
                    style={{ width: `${modulesPct}%` }}
                  />
                </div>
                <p className="text-xs text-muted-foreground mt-1">
                  {d.modules.remaining === 0
                    ? '✓ All modules complete'
                    : `${d.modules.remaining} module${d.modules.remaining !== 1 ? 's' : ''} remaining`}
                </p>
              </>
            ) : <p className="text-2xl font-bold text-muted-foreground/50 mt-1">—</p>}
          </div>

        </div>

        {/* ── Leaderboards ── */}
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
          <LeaderboardCard
            title={`🏆 ${month} Leaderboard`}
            entries={d?.thisMonthLeaderboard ?? []}
            emptyText="No closes yet."
          />
          <LeaderboardCard
            title={`📅 ${lastMonth} Final Standings`}
            entries={d?.lastMonthLeaderboard ?? []}
            emptyText="No data for last month."
          />
        </div>

        </PageBody>
      </TeamsShell>
  )
}
