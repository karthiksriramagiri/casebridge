'use client'

import { useEffect, useState } from 'react'
import {
  PageHeader, PageBody, LeaderboardCard, Skeleton, type LeaderboardEntry,
} from '@/app/teams/_components/shared'

interface LeaderboardData {
  thisMonthLeaderboard: LeaderboardEntry[]
  lastMonthLeaderboard: LeaderboardEntry[]
  thisMonthLabel: string
  lastMonthLabel: string
}

export default function AdminLeaderboardPage() {
  const [data, setData] = useState<LeaderboardData | null>(null)
  const [loading, setLoading] = useState(true)

  useEffect(() => {
    let cancelled = false
    fetch('/api/teams/admin/leaderboard')
      .then((r) => r.json())
      .then((d) => { if (!cancelled) setData(d) })
      .finally(() => { if (!cancelled) setLoading(false) })
    return () => { cancelled = true }
  }, [])

  const topThisMonth = data?.thisMonthLeaderboard[0]

  return (
    <>
      <PageHeader
        title="Leaderboard"
        description="Closes by rep, ranked — the same standings reps see on their own Home page."
      />
      <PageBody>
        {loading ? (
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            <Skeleton className="h-80" />
            <Skeleton className="h-80" />
          </div>
        ) : (
          <>
            {topThisMonth && topThisMonth.count > 0 && (
              <p className="text-sm text-muted-foreground">
                🏆 Leading {data?.thisMonthLabel}: <span className="font-semibold text-foreground">{topThisMonth.name}</span> with {topThisMonth.count} {topThisMonth.count === 1 ? 'close' : 'closes'}.
              </p>
            )}
            <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
              <LeaderboardCard
                title={`🏆 ${data?.thisMonthLabel ?? 'This Month'} Leaderboard`}
                entries={data?.thisMonthLeaderboard ?? []}
                emptyText="No closes yet."
              />
              <LeaderboardCard
                title={`📅 ${data?.lastMonthLabel ?? 'Last Month'} Final Standings`}
                entries={data?.lastMonthLeaderboard ?? []}
                emptyText="No data for last month."
              />
            </div>
          </>
        )}
      </PageBody>
    </>
  )
}
