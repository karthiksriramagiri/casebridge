// ─── Pay calculation rules ───────────────────────────────────────────────────
// Shift:       2:00 PM – 11:00 PM EST (9 regular hours)
// Rounding:    floor each session to nearest 0.05h; ignore sessions < 0.05h
// Pay period:  bi-weekly (every 14 days), anchored to Fri Jul 17, 2026
// Commission:  $25 per signed case, $0 per replacement case (as of Jun 13, 2026)

/* What a rep is paid for an hour of the shift.

   The Team Center pays this and the rep's own pay page shows it, so the
   Financial Center reads it from here rather than keeping a second copy
   that can drift from what people are actually paid. A rep with a rate of
   their own in the Team Center overrides it; everyone else is on this. */
export const STANDARD_HOURLY = 5

export const OVERTIME_HOURLY = 6

// Legacy rates: cases signed on or before Jun 12, 2026
export const COMMISSION_PER_CLOSED = 25
export const COMMISSION_PER_REPLACEMENT = 10

// New rates effective Jun 13, 2026 onward
export const COMMISSION_CUTOFF = new Date(Date.UTC(2026, 5, 13)) // Jun 13, 2026
export const COMMISSION_PER_CLOSED_NEW = 30
export const COMMISSION_PER_REPLACEMENT_NEW = 0  // replacements no longer earn commission
export const COMMISSION_OT_CLOSE = 50            // OT close flat commission (overrides per-close rate)

// Tier-based commission (resets every calendar month)
// Tier 1: closes 1–15  → $30 each
// Tier 2: closes 16–25 → $40 each
// Tier 3: closes 26+   → $50 each
export function tierCommission(closeNumber: number): { tier: number; rate: number } {
  if (closeNumber <= 15) return { tier: 1, rate: 30 }
  if (closeNumber <= 25) return { tier: 2, rate: 40 }
  return { tier: 3, rate: 50 }
}

export const DEFAULT_REPLACEMENT_WINDOW_DAYS = 28

// Bi-weekly anchor: confirmed pay date Fri Jul 17, 2026
// (Jul 3 was a special early payout due to Jul 4 holiday, covering Jun 26–Jul 17)
const ANCHOR_PAY_DATE = new Date(Date.UTC(2026, 6, 17)) // July 17, 2026 UTC
const TWO_WEEKS_MS = 14 * 24 * 60 * 60 * 1000

// Override period start for pay dates that cover non-standard periods.
// Key = pay date (YYYY-MM-DD), value = period start (YYYY-MM-DD).
export const PERIOD_START_OVERRIDES: Record<string, string> = {
  '2026-07-17': '2026-06-26', // Jul 4 holiday moved Jul 10 payout → Jul 17; period covers Jun 26–Jul 17
}

/* When a payout slips, the whole cadence slides with it rather than snapping
   back on the next cycle — snapping back would leave a one-week period behind
   the delayed date, which is not a pay period anyone works.

   A shift applies to every pay date on or after `from`, so dates already paid
   keep the schedule they were actually paid on. `from` is the ORIGINAL date
   being moved, not the new one. */
const SCHEDULE_SHIFTS: { from: string; days: number; why: string }[] = [
  { from: '2026-10-09', days: 7, why: 'October payout runs to Oct 16' },
  { from: '2026-12-04', days: 7, why: 'pay moves a week back from the work it covers — see PAY_LAG_DAYS' },
]

/* The week between the end of the work and the day it is paid.

   The period used to end on payday: people were paid on Friday for hours
   worked up to that same Friday, which left no time to check a timesheet
   or settle a commission before the money went out. It now ends a week
   earlier — Fri Dec 18 pays Nov 28 through Dec 11, Fri Jan 1 pays Dec 12
   through Dec 25 — so a fortnight is closed and reviewable before it is
   paid. The fortnight itself is unchanged in length.

   The pay dates move with it rather than the periods sliding underneath
   them, which is what SCHEDULE_SHIFTS above does: Dec 11 becomes Dec 18
   and every later date follows, while Nov 27 and everything before it
   keeps the schedule it was actually paid on. */
export const PAY_LAG_DAYS = 7

/* The first pay date that pays a week in arrears.

   Pay dates before this one are left exactly as they were paid: their
   period still runs from the previous pay date up to their own. A rule
   applied backwards would rewrite fortnights that have already been paid
   and re-cut the commission windows inside them. */
const PAY_LAG_FROM = '2026-12-18'

const DAY_MS = 24 * 60 * 60 * 1000
const iso = (d: Date) => d.toISOString().slice(0, 10)

/* The fortnight a given pay date pays for, as [start, end).

   `end` is exclusive, the way every caller already queries it — a period
   ending Dec 11 returns Dec 12, so `date < end` keeps Dec 11 in. */
export function payPeriodFor(payDate: Date, prevPayDate: Date | null): { start: Date; end: Date } {
  const key = iso(payDate)
  if (key >= PAY_LAG_FROM) {
    const end = new Date(payDate.getTime() - (PAY_LAG_DAYS - 1) * DAY_MS)
    return { start: new Date(end.getTime() - TWO_WEEKS_MS), end }
  }
  const override = PERIOD_START_OVERRIDES[key]
  return {
    start: override ? new Date(`${override}T00:00:00Z`) : (prevPayDate ?? payDate),
    end: payDate,
  }
}

/** Days of accumulated shift that apply to an unshifted pay date. */
function shiftMsFor(unshiftedMs: number): number {
  let days = 0
  for (const s of SCHEDULE_SHIFTS) {
    if (unshiftedMs >= Date.parse(`${s.from}T00:00:00Z`)) days += s.days
  }
  return days * 24 * 60 * 60 * 1000
}

const applyShift = (ms: number) => new Date(ms + shiftMsFor(ms))

/**
 * Generates bi-weekly pay dates centered around `now`.
 * Every pay date is exactly 14 days apart from the previous.
 */
function nearbyPayDates(now: Date): Date[] {
  const cycles = Math.round((now.getTime() - ANCHOR_PAY_DATE.getTime()) / TWO_WEEKS_MS)
  const dates: Date[] = []
  for (let i = cycles - 4; i <= cycles + 4; i++) {
    dates.push(applyShift(ANCHOR_PAY_DATE.getTime() + i * TWO_WEEKS_MS))
  }
  return dates.sort((a, b) => a.getTime() - b.getTime())
}

/**
 * All pay dates from `periodsBack` pay periods ago up to 4 ahead, sorted ascending.
 * Used to enumerate historical pay periods.
 */
export function recentPayDates(now: Date, periodsBack = 8): Date[] {
  const cycles = Math.round((now.getTime() - ANCHOR_PAY_DATE.getTime()) / TWO_WEEKS_MS)
  const dates: Date[] = []
  for (let i = cycles - periodsBack; i <= cycles + 4; i++) {
    dates.push(applyShift(ANCHOR_PAY_DATE.getTime() + i * TWO_WEEKS_MS))
  }
  return dates.sort((a, b) => a.getTime() - b.getTime())
}

/* The next payment date, counting today.

   Compared by date and not by timestamp: a pay date is stamped at
   midnight UTC, so an instant-comparison made payday roll to the one
   after it the moment the day began — on the morning of Fri Dec 18 the
   page said the next payday was Jan 1 and showed the fortnight after the
   one being paid that day. A payday is the next payday until it is over. */
export function nextPaymentDate(now = new Date()): Date {
  const today = iso(now)
  const dates = nearbyPayDates(now)
  return dates.find(d => iso(d) >= today) ?? dates[dates.length - 1]
}

/** The pay date immediately before `payDate`, for the legacy period shape. */
function payDateBefore(payDate: Date, now: Date): Date | null {
  const dates = nearbyPayDates(now)
  return [...dates].reverse().find(d => d.getTime() < payDate.getTime()) ?? null
}

/* The fortnight the next payday pays for.

   It is the period of the NEXT pay date rather than the span since the
   last one, because the two stopped being the same thing when pay moved a
   week behind the work: on Fri Dec 18 the fortnight being paid is Nov 28
   to Dec 11, which closed a week ago. */
export function currentPayPeriod(now = new Date()): { start: Date; end: Date } {
  const nextPay = nextPaymentDate(now)
  return payPeriodFor(nextPay, payDateBefore(nextPay, now))
}

/** Start of the fortnight the next payday covers. */
export function currentPayPeriodStart(now = new Date()): Date {
  return currentPayPeriod(now).start
}

/* The fortnight actually being worked right now, as opposed to the one the
   next payday pays for — those stopped being the same fortnight once pay
   moved a week behind the work. Between Dec 26 and the night of Jan 1, the
   next payday (Jan 1) pays for Dec 12–25, a fortnight that already closed;
   the one in progress is Dec 26–Jan 8, paid Jan 15. A rep's own pay page
   wants this one at the top, with Dec 12–25 folded into Previous Paychecks
   as a closed, unpaid cheque. */
export function payPeriodInProgress(now = new Date()): { start: Date; end: Date; payDate: Date } {
  const dates = recentPayDates(now, 8)
  for (let i = 1; i < dates.length; i++) {
    const period = payPeriodFor(dates[i], dates[i - 1])
    if (now.getTime() >= period.start.getTime() && now.getTime() < period.end.getTime()) {
      return { ...period, payDate: dates[i] }
    }
  }
  // No tiled period contains `now` (e.g. far outside the lag era) — fall
  // back to the period of the next payday, the old behaviour.
  return { ...currentPayPeriod(now), payDate: nextPaymentDate(now) }
}

/* Exclusive end of that fortnight.

   Callers used `nextPaymentDate` for this, which is only the same date
   while pay lands on the day the work stops. */
export function currentPayPeriodEnd(now = new Date()): Date {
  return currentPayPeriod(now).end
}

/* The Eastern calendar date, which is the day a shift belongs to.

   The timeclock stamped `date` with `new Date().toISOString().slice(0,10)`,
   which is UTC. From 7 PM Eastern onwards UTC has already turned over, so
   an evening session was filed under tomorrow: Camilo's Friday 9:18 PM sat
   on Saturday's row, under Saturday's total, beside Saturday's morning
   shift. On the paycheck the two read as one day holding overlapping
   sessions, because the page shows the time and not the date.

   Eastern because that is the day every other pay rule here is written
   against — the shift start hours, the lateness window, the pay period
   boundaries. */
export function easternDay(at: Date = new Date()): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/New_York',
    year: 'numeric', month: '2-digit', day: '2-digit',
  }).format(at)
}

/** Format a date as "Fri Jun 13" */
export function fmtPayDate(d: Date): string {
  return d.toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric', timeZone: 'UTC' })
}

/* Billable hours for ONE day's entries.

   Overlapping sessions are merged before anything is counted. Nobody is on
   the clock twice at once, and the old behaviour summed each entry on its
   own: a rep who clocked in at 6:01 AM, left that session open, and clocked
   in again at 9:18 PM for an hour was paid for both — the hour inside the
   long session counted a second time. One day of Camilo's read 17.50h
   against 16.48h actually worked, and the firm paid the difference.

   Merging rather than rejecting the second entry, because the overlap is
   not always the shorter one being wrong: two genuine sessions can abut or
   overlap by a minute after a reconnect, and the honest answer is the union
   of the time covered, not a choice between them.

   The rules that were there still apply, now per merged span:
     - ignore anything under 0.05h
     - floor to the nearest 0.05h
*/
export function billableHoursForDay(entries: { clock_in: string; clock_out: string | null }[], nowMs = Date.now()): number {
  const spans = entries
    .map((e) => ({
      start: new Date(e.clock_in).getTime(),
      end: e.clock_out ? new Date(e.clock_out).getTime() : nowMs,
    }))
    /* A session that ends before it starts is not a negative amount of
       work; it is a broken row, and it must not shorten the day by being
       merged into one. */
    .filter((s) => Number.isFinite(s.start) && Number.isFinite(s.end) && s.end > s.start)
    .sort((a, b) => a.start - b.start)

  const merged: { start: number; end: number }[] = []
  for (const s of spans) {
    const last = merged[merged.length - 1]
    /* `<=` so sessions that merely touch — one clocking out at the instant
       the next clocks in — become one span rather than two that each lose
       up to three minutes to the floor below. */
    if (last && s.start <= last.end) last.end = Math.max(last.end, s.end)
    else merged.push({ ...s })
  }

  let total = 0
  for (const m of merged) {
    const rawHours = (m.end - m.start) / 3_600_000
    if (rawHours < 0.05) continue
    total += Math.floor(rawHours / 0.05) * 0.05
  }
  return Math.round(total * 1000) / 1000
}

/**
 * Given total billable hours for a day, return { regular, overtime }.
 * Regular shift = 9h (2PM–11PM EST). Anything beyond = overtime.
 */
export function splitOvertimeHours(hours: number): { regular: number; overtime: number } {
  const regular = Math.min(hours, 9)
  const overtime = Math.max(0, hours - 9)
  return { regular, overtime }
}

/** Compute gross pay for a set of hours + hourly rate (no commission) */
export function grossPay(regularHours: number, overtimeHours: number, hourlyRate: number): number {
  return regularHours * hourlyRate + overtimeHours * OVERTIME_HOURLY
}

/** Maps a shift value (from profiles.shift) to the shift start hour in EST (24h). */
export function shiftStartHourEST(shift: string | null | undefined): number {
  switch (shift) {
    case 'morning':
    case 'morning_afternoon': return 10  // 7 AM PST = 10 AM EST
    case 'afternoon':
    case 'afternoon_evening': return 15  // 12 PM PST = 3 PM EST
    case 'early_evening':     return 17  // 2 PM PST = 5 PM EST
    case 'evening':           return 18  // 3 PM PST = 6 PM EST
    /* Overnight had no case here, so the one rep on it was measured against
       the 2 PM fallback and read as nine hours late every night. */
    case 'overnight':         return 0   // 9 PM PST = midnight EST
    default:                  return 14  // fallback: 2 PM EST
  }
}

/** EST offset in hours (–5 standard, –4 daylight). Uses JS Intl for accuracy. */
export function clockInIsLate(clockInIso: string, shift?: string | null): { late: boolean; minutesLate: number; shiftStartHour: number } {
  const clockIn = new Date(clockInIso)
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/New_York',
    hour: 'numeric', minute: 'numeric', hour12: false,
  }).formatToParts(clockIn)
  const hour = parseInt(parts.find(p => p.type === 'hour')?.value ?? '0', 10)
  const minute = parseInt(parts.find(p => p.type === 'minute')?.value ?? '0', 10)
  const shiftHour = shiftStartHourEST(shift)
  const shiftStartMinutes = shiftHour * 60
  const clockInMinutes = hour * 60 + minute
  const minutesLate = clockInMinutes - shiftStartMinutes
  return { late: minutesLate >= 10, minutesLate: Math.max(0, minutesLate), shiftStartHour: shiftHour }
}
