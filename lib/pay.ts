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
]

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

/** Returns the next payment date (on/after today) */
export function nextPaymentDate(now = new Date()): Date {
  const todayMs = now.getTime()
  const dates = nearbyPayDates(now)
  return dates.find(d => d.getTime() >= todayMs) ?? dates[dates.length - 1]
}

/** Returns the start of the current pay period (the pay date before today) */
export function currentPayPeriodStart(now = new Date()): Date {
  const nextPay = nextPaymentDate(now)
  const nextPayStr = nextPay.toISOString().slice(0, 10)
  if (PERIOD_START_OVERRIDES[nextPayStr]) {
    return new Date(PERIOD_START_OVERRIDES[nextPayStr])
  }
  const todayMs = now.getTime()
  const dates = nearbyPayDates(now)
  const prev = [...dates].reverse().find(d => d.getTime() < todayMs)
  return prev ?? dates[0]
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
