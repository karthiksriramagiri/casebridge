import type { SupabaseClient } from '@supabase/supabase-js'
import {
  payPeriodInProgress, fmtPayDate,
  billableHoursForDay, recentPayDates, payPeriodFor,
  tierCommission,
  STANDARD_HOURLY,
  DEFAULT_REPLACEMENT_WINDOW_DAYS,
} from '@/lib/pay'
import { reconnectBonusesFor, reconnectDeductionsFor, closerShareCents } from '@/lib/mia/reconnect-bonus'

/* One paycheck, built once.

   The rep's own pay page and the admin's view of it both read this. Two
   implementations of the same payroll is how a rep and the person paying
   them end up looking at different numbers with no way to say which is
   right, so there is one.

   `profileId` is whose cheque it is. `repName` is the text the ghl_leads
   `closer` column carries for them — closed_by_profile_id is null on most
   rows, so the name is what actually matches. */

const HOURLY_RATE = STANDARD_HOURLY

/* Loose on purpose: the caller passes a service-role client built with
   its own generics, and pinning them here only makes the two disagree. */
type Admin = SupabaseClient<any, any, any>

export async function buildPaycheck(admin: Admin, profileId: string, repName: string) {
  const now = new Date()
  const nowMs = now.getTime()
  const todayStr = now.toISOString().slice(0, 10)
  /* The fortnight actually being worked, and the day it will be paid. Not
     the fortnight of the next payday — pay runs a week behind the work it
     covers, so between Dec 26 and the night of Jan 1 the next payday
     (Jan 1) is for Dec 12–25, which already closed; the rep's own page
     wants the one still open at the top, with Dec 12–25 folded into their
     previous paychecks below as closed but not yet paid. */
  const { start: periodStart, end: periodEnd, payDate } = payPeriodInProgress(now)
  const periodStartStr = periodStart.toISOString().slice(0, 10)
  const periodEndStr   = periodEnd.toISOString().slice(0, 10)

  // Build list of previous completed pay periods (last 4)
  const allPayDates = recentPayDates(now, 4)
  const pastDates = allPayDates.filter(d => d.getTime() < payDate.getTime())
  const completedPeriods: { payDate: Date; start: Date; end: Date }[] = []
  for (let i = 0; i < pastDates.length; i++) {
    const p = payPeriodFor(pastDates[i], i > 0 ? pastDates[i - 1] : null)
    /* The oldest date in the window has no predecessor to measure a legacy
       period from, so it would read as starting on its own pay date. It is
       the edge of the list, not a fortnight anyone worked. */
    if (p.start.getTime() >= p.end.getTime()) continue
    /* Only fortnights that finished before the one being paid now. A
       period is identified by its pay date, not by the gap between two of
       them — those stopped being the same span once pay moved back. */
    if (p.end.getTime() <= periodStart.getTime()) {
      completedPeriods.push({ payDate: pastDates[i], ...p })
    }
  }
  const prevPeriods = completedPeriods.slice(-4)
  const historyStartStr = prevPeriods.length > 0
    ? prevPeriods[0].start.toISOString().slice(0, 10)
    : periodStartStr


  const [timeRes, histTimeRes, casesRes, todayRes] = await Promise.all([
    // Time entries for current period (with IDs for session detail)
    admin.from('time_entries')
      .select('id, date, clock_in, clock_out')
      .eq('profile_id', profileId)
      .gte('date', periodStartStr)
      .lt('date', periodEndStr)
      .order('date', { ascending: true })
      .order('clock_in', { ascending: true }),

    // Time entries for historical periods (with IDs for session detail)
    admin.from('time_entries')
      .select('id, date, clock_in, clock_out')
      .eq('profile_id', profileId)
      .gte('date', historyStartStr)
      .lt('date', periodStartStr)
      .order('date', { ascending: true })
      .order('clock_in', { ascending: true }),

    // All cases closed by this rep — match by profile_id OR closer name
    admin.from('ghl_leads')
      .select('id, contact_name, case_status, qualified_at, firms(replacement_window_days)')
      .or(`closed_by_profile_id.eq.${profileId}${repName ? `,closer.ilike.${repName}` : ''}`)
      .order('qualified_at', { ascending: false }),

    // Today's time entries for the timeclock widget
    admin.from('time_entries')
      .select('id, clock_in, clock_out')
      .eq('profile_id', profileId)
      .eq('date', todayStr)
      .order('clock_in', { ascending: true }),
  ])

  // --- Current period: aggregate hours by day, keep individual sessions ---
  type SessionEntry = { id: string; clock_in: string; clock_out: string | null; hours: number; pay: number }
  type DayEntry = { date: string; totalHours: number; totalPay: number; sessions: SessionEntry[] }

  function buildDailySessions(
    rows: { id: string; date: string; clock_in: string; clock_out: string | null }[]
  ): { sessions: DayEntry[]; totalHours: number } {
    const byDay: Record<string, typeof rows> = {}
    for (const e of rows) {
      if (!byDay[e.date]) byDay[e.date] = []
      byDay[e.date].push(e)
    }
    let totalHours = 0
    const days: DayEntry[] = []
    for (const [date, entries] of Object.entries(byDay)) {
      const billable = billableHoursForDay(entries.map(e => ({ clock_in: e.clock_in, clock_out: e.clock_out })))
      totalHours += billable
      const sessionEntries: SessionEntry[] = entries.map(e => {
        const endMs = e.clock_out ? new Date(e.clock_out).getTime() : nowMs
        const rawH = Math.max(0, (endMs - new Date(e.clock_in).getTime()) / 3_600_000)
        const h = Math.round(rawH * 100) / 100
        return { id: e.id, clock_in: e.clock_in, clock_out: e.clock_out, hours: h, pay: Math.round(h * HOURLY_RATE * 100) / 100 }
      })
      days.push({ date, totalHours: billable, totalPay: Math.round(billable * HOURLY_RATE * 100) / 100, sessions: sessionEntries })
    }
    days.sort((a, b) => a.date.localeCompare(b.date))
    return { sessions: days, totalHours: Math.round(totalHours * 100) / 100 }
  }

  const { sessions: dailySessions, totalHours } = buildDailySessions(timeRes.data || [])

  // --- Classify cases with tier-based commission (resets monthly) ---
  type CaseEntry = {
    id: string; name: string; date: string; eligibleAt: Date
    commission: number; tier: number; closeNumber: number
    /** What the case paid before any reconnection split. */
    fullRate?: number
    /** Who took the other 25%, when somebody else brought the client back. */
    sharedWith?: string | null
  }
  const caseSeen = new Set<string>()

  /* Cases that were replaced, kept rather than dropped.

     A replaced case used to vanish from this page entirely, so a rep's
     cheque went down overnight with nothing on it to say which case had
     gone or why — the only way to find out was to ask. They are listed
     now, marked replaced and paying nothing, which is what a replacement
     has earned since Jun 13 2026.

     They stay out of every total and out of the tier numbering: a
     replacement is a case swapped for another, so counting it would move
     every later close of the month up a place it did not earn. */
  const replacedCases: { id: string; name: string; date: string; eligibleAt: Date }[] = []

  // First pass: collect all non-replacement signed cases
  const rawCases: { id: string; name: string; date: string; eligibleAt: Date; monthKey: string }[] = []
  for (const c of casesRes.data || []) {
    if (!c.qualified_at) continue

    const dedupeKey = `${(c.contact_name || '').toLowerCase()}|${c.qualified_at.slice(0, 10)}`

    const isReplacement = (c.case_status || '').toLowerCase() === 'replacement'
    if (isReplacement) {
      /* Deduped against itself only — a replaced case that also has a
         live row under the same name and day is the same case twice, and
         the live one is the one that counts. */
      if (!replacedCases.some(r => `${r.name.toLowerCase()}|${r.date}` === dedupeKey)) {
        /* Dated by the day it would have cleared, so the list can be cut
           to the cheque it actually left rather than showing every
           replacement the rep has ever had. */
        const rWindow = (c.firms as any)?.replacement_window_days ?? DEFAULT_REPLACEMENT_WINDOW_DAYS
        replacedCases.push({
          id: c.id,
          name: c.contact_name || 'Unknown',
          date: c.qualified_at.slice(0, 10),
          eligibleAt: new Date(new Date(c.qualified_at).getTime() + rWindow * 24 * 60 * 60 * 1000),
        })
      }
      continue
    }

    if (caseSeen.has(dedupeKey)) continue
    caseSeen.add(dedupeKey)

    const qualifiedAt = new Date(c.qualified_at)
    const windowDays = (c.firms as any)?.replacement_window_days ?? DEFAULT_REPLACEMENT_WINDOW_DAYS
    const eligibleAt = new Date(qualifiedAt.getTime() + windowDays * 24 * 60 * 60 * 1000)
    rawCases.push({
      id: c.id,
      name: c.contact_name || 'Unknown',
      date: c.qualified_at.slice(0, 10),
      eligibleAt,
      monthKey: c.qualified_at.slice(0, 7), // YYYY-MM
    })
  }

  /* Cases this rep closed that somebody else got back on the phone.

     A quarter of the commission moves to whoever reconnected it, so the
     closer's share of those cases drops to 75%. Looked up before the tiers
     are assigned, because the deduction applies to the rate the case earned
     and not to some flat figure. */
  const deductions = await reconnectDeductionsFor(
    admin, profileId, repName ?? '', rawCases.map(c => c.id),
  )

  // Sort by sign date to assign close numbers within each month
  rawCases.sort((a, b) => a.date.localeCompare(b.date))
  const monthCounts: Record<string, number> = {}
  const allSignedCases: CaseEntry[] = rawCases.map(c => {
    monthCounts[c.monthKey] = (monthCounts[c.monthKey] || 0) + 1
    const closeNumber = monthCounts[c.monthKey]
    const { tier, rate } = tierCommission(closeNumber)

    /* The case still counts as a close and still sets the tier — the rep
       did close it. Only what they collect on it changes. */
    const given = deductions.get(c.id)
    const commission = given ? closerShareCents(rate) / 100 : rate

    return {
      ...c, commission, tier, closeNumber,
      fullRate: rate,
      sharedWith: given?.reconnectedByName ?? null,
    }
  })

  /* What this paycheck pays, counted to the pay date rather than to now.

     These used to be the same list: cases whose replacement window had
     cleared on or before today. That is the right answer to "what have I
     earned so far" and the wrong one to "what is this cheque", because a
     case clearing the day before payday is on the cheque and was not being
     counted — the figure crept up over the fortnight and only became the
     real one on the morning of the pay date. Nobody could plan against it,
     and a case clearing tomorrow looked like it belonged to next month.

     So the period now runs to its own end:

       cleared      already through its window — banked
       clearing     will clear before payday — on this cheque
       pending      clears after payday — a future cheque

     `eligibleThisPeriod` keeps its name and now means the whole cheque,
     because that is what every caller was already treating it as. */
  /* A commission is measured against the pay dates, not the fortnight of
     work: it is on this cheque when its replacement window clears between
     the last payday and this one. Those used to be the period's own two
     ends and no longer are — a case clearing Dec 14 belongs to the Dec 18
     cheque even though the fortnight it pays for closed on Dec 11. */
  /* The window a commission belongs to is the PERIOD, not the gap between
     paydays.

     These were the same thing until pay moved a week behind the work. Once
     they split, measuring to the pay date pulled in cases clearing Dec 12
     to Dec 17 — a week after the fortnight closed — so a cheque labelled
     "Nov 28 – Dec 11" paid for cases that cleared outside it and the two
     halves of the period did not add up to it.

     Periods tile exactly (Nov 28–Dec 11, Dec 12–Dec 25, …), so taking the
     period's own window gives every clearing date exactly one cheque: the
     Dec 12–17 cases move to Jan 1, where the dates say they belong.

     It opens at the previous period's end rather than at this one's start,
     which is the same instant except across the one-off gap the schedule
     shift left at Nov 27 — six cases cleared that day and would otherwise
     fall through it. */
  const prevPeriodEnd = prevPeriods.length > 0
    ? prevPeriods[prevPeriods.length - 1].end
    : periodStart
  const windowOpen = prevPeriodEnd < periodStart ? prevPeriodEnd : periodStart
  const cleared = allSignedCases.filter(
    c => c.eligibleAt >= windowOpen && c.eligibleAt <= now
  )
  const clearingBeforePayday = allSignedCases.filter(
    c => c.eligibleAt > now && c.eligibleAt < periodEnd
  )
  const eligibleThisPeriod = [...cleared, ...clearingBeforePayday]
  // Pending: clears after this paycheck, so it belongs to a future one.
  const signedPending = allSignedCases.filter(
    c => c.eligibleAt >= periodEnd
  )

  const hourlyEarnings   = Math.round(totalHours * HOURLY_RATE * 100) / 100
  const commissionSigned = eligibleThisPeriod.reduce((sum, c) => sum + c.commission, 0)
  /* Kept apart so the page can show what is already banked against what is
     still to clear — the difference is the only part of the figure that can
     still change, and it changes by a case being replaced. */
  const commissionCleared  = cleared.reduce((sum, c) => sum + c.commission, 0)
  const commissionClearing = clearingBeforePayday.reduce((sum, c) => sum + c.commission, 0)
  /* MIA reconnections.

     A quarter of a case's commission, moved from the closer to whoever got
     the client back on the phone.

     This is the receiving half of the split — the giving half is applied to
     the closer's own cases above, so the case's commission is never paid
     twice and never paid more than once over.

     Counted into the estimate straight away, with no replacement window:
     the share is for making the call, and a case that is later replaced does
     not un-make it. */
  const reconnectBonuses = await reconnectBonusesFor(admin, profileId, repName ?? '')
  const reconnectEarnings = Math.round(reconnectBonuses.reduce((s, b) => s + b.amount, 0) * 100) / 100

  const totalEstimated   = Math.round((hourlyEarnings + commissionSigned + reconnectEarnings) * 100) / 100

  // --- Historical periods: check eligibility against paycheck date (not today) ---
  const histRows = histTimeRes.data || []

  const previousPeriods = prevPeriods.map(({ payDate: paidOn, start, end }, i) => {
    /* `start`/`end` already carry the override and the lag — payPeriodFor
       works both out from the pay date. `end` is exclusive, so the last
       day shown is the day before it. */
    const startStr = start.toISOString().slice(0, 10)
    const endStr   = end.toISOString().slice(0, 10)

    const periodRows = histRows.filter(e => e.date >= startStr && e.date < endStr)
    const { sessions: periodDailySessions, totalHours: periodHours } = buildDailySessions(periodRows)
    const periodHourlyPay = Math.round(periodHours * HOURLY_RATE * 100) / 100

    /* Cases whose replacement window cleared between the previous payday
       and this one — measured on the pay dates, as above. */
    const openedAt = i > 0 ? prevPeriods[i - 1].end : start
    const eligibleInPeriod = allSignedCases.filter(
      c => c.eligibleAt >= openedAt && c.eligibleAt < end
    )
    const periodCommission = eligibleInPeriod.reduce((sum, c) => sum + c.commission, 0)
    const periodTotal = Math.round((periodHourlyPay + periodCommission) * 100) / 100

    /* Same window as the commission above — a replacement is dated by the
       day it would have cleared, so it belongs to whichever cheque that
       falls on, same as a signed case does. */
    const periodReplaced = replacedCases
      .filter(c => c.eligibleAt >= openedAt && c.eligibleAt < end)
      .map(({ id, name, date }) => ({ id, name, date }))
      .sort((a, b) => b.date.localeCompare(a.date))

    return {
      start: startStr,
      end: endStr,
      payDate: fmtPayDate(paidOn),
      hours: periodHours,
      hourlyPay: periodHourlyPay,
      commissionCases: eligibleInPeriod.length,
      commission: periodCommission,
      total: periodTotal,
      dailySessions: periodDailySessions,
      eligibleCases: eligibleInPeriod.map(({ id, name, date, commission, tier, closeNumber }) => ({ id, name, date, commission, tier, closeNumber })),
      replaced: periodReplaced,
    }
  }).reverse() // Most recent first

  return {
    period: {
      start: periodStartStr,
      end: periodEndStr,
      nextPayDate: fmtPayDate(payDate),
    },
    hours: {
      total: totalHours,
      dailySessions,
    },
    reconnections: {
      /* Cases this rep brought back that somebody else closed. */
      total: reconnectEarnings,
      count: reconnectBonuses.length,
      items: reconnectBonuses,
    },
    cases: {
      /* The whole cheque, with each case saying whether it has cleared its
         replacement window yet or is still to clear before payday. */
      eligibleThisPeriod: eligibleThisPeriod
        .map(({ id, name, date, commission, tier, closeNumber, eligibleAt, fullRate, sharedWith }) => ({
          id, name, date, commission, tier, closeNumber, fullRate, sharedWith,
          clearsOn: eligibleAt.toISOString().slice(0, 10),
          cleared: eligibleAt <= now,
        }))
        .sort((a, b) => a.clearsOn.localeCompare(b.clearsOn)),
      pending: signedPending.map(({ id, name, date, commission, tier, closeNumber, eligibleAt, fullRate, sharedWith }) => ({
        id, name, date, commission, tier, closeNumber, fullRate, sharedWith,
        clearsOn: eligibleAt.toISOString().slice(0, 10),
      })),
      /* Shown, not silently removed — see where these are collected. They
         pay nothing and count toward nothing; they are here so a rep can
         see which case left the cheque. */
      /* Only the ones that would have been on this cheque. A rep looking
         at a smaller total wants the cases that left it, not a running
         history of every replacement they have ever had. */
      replaced: replacedCases
        .filter(c => c.eligibleAt >= windowOpen && c.eligibleAt < periodEnd)
        .map(({ id, name, date }) => ({ id, name, date }))
        .sort((a, b) => b.date.localeCompare(a.date)),
    },
    pay: {
      hourlyRate: HOURLY_RATE,
      hourlyEarnings,
      commissionSigned,
      commissionCleared,
      commissionClearing,
      clearingCount: clearingBeforePayday.length,
      totalEstimated,
    },
    previousPeriods,
    todayEntries: todayRes.data || [],
  }
}
