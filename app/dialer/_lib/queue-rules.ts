/* ═══════════════════════════════════════════════════════════════════════════
   What the floor calls, in what order, and when.

   Every decision about priority and scheduling lives in this file and nothing
   in it touches the database or the network. The engine reads these rules; it
   does not have opinions of its own.

   ─── The rebuild, 2026-12-20 ───────────────────────────────────────────────

   The queue used to rank by pipeline stage: a ladder of MIA over Contract
   Sent over Chase and so on, with a "fresh" tier on top. It now ranks by two
   facts about the lead itself — how long ago it arrived, and how long ago the
   accident happened — and stage is reduced to a filter.

   Two tiers, and nothing else:

     TIER 1   arrived in the last 72 hours. Called eight times a day on a
              two-hour beat, first call 11am Eastern and the window closing
              at midnight Pacific, because speed to lead is the whole game.

     TIER 2   arrived 4 to 21 days ago. Worked as a list, most valuable
              first: accidents inside 30 days before accidents inside 12
              months, and within each, the lead that arrived most recently.

   Anything older than 21 days is not called at all. That is the single
   biggest lever in here — it holds back about four fifths of the callable
   pipeline — and it is deliberate.
   ═══════════════════════════════════════════════════════════════════════════ */

// ─── What we call ────────────────────────────────────────────────────────────

/* The only four stages the floor dials.

   Appointment Scheduled and MIA were callable before and are not now. An
   appointment is a booked event somebody else owns, and MIA belongs to the
   reconnection board; neither is a lead to work down a list. */
export const CALLABLE_STAGES = [
  'no response',
  'follow up required',
  'chase',
  'contract sent',
] as const

export type CallableStage = typeof CALLABLE_STAGES[number]

const CALLABLE = new Set<string>(CALLABLE_STAGES)

export function isCallableStage(stageName: string | null | undefined): boolean {
  return CALLABLE.has(String(stageName ?? '').trim().toLowerCase())
}

/* Stages that must never be dialled, checked again when a lead is handed out.

   Not being in CALLABLE_STAGES already keeps a stage out of the sweep, and
   for a stage that was never callable that is enough. It is not enough for
   one a lead can move INTO: an attempt is planned against the stage a lead
   was in when the sweep ran, and the row keeps that name afterwards. A lead
   swept from Chase at nine and signed at ten still holds a pending Chase
   attempt, so the floor would ring someone whose paperwork is already out. */
export const NEVER_CALL_STAGES = [
  'new lead', 'appointment scheduled', 'mia', 'pending send',
  'signed/sent', 'not qualified', 'replacement',
] as const

const NEVER_CALL = new Set<string>(NEVER_CALL_STAGES)

export function isNeverCallStage(stageName: string | null | undefined): boolean {
  return NEVER_CALL.has(String(stageName ?? '').trim().toLowerCase())
}

// ─── How old a lead may be ───────────────────────────────────────────────────

/** Tier 1: arrived within this many hours. Called on the two-hour beat. */
export const TIER1_WINDOW_HOURS = 72

/* Tier 2 opens here and closes at the cutoff.

   There is a gap between the end of tier 1 (72 hours, day 3) and the start
   of tier 2 (day 4): a lead in its fourth day is in neither tier and is not
   called that day. That is what was asked for. Setting this to 3 closes the
   gap, and is the one line to change if the silent day turns out to matter. */
export const TIER2_START_DAYS = 4

/** Nothing older than this is called, in any tier. */
export const MAX_LEAD_AGE_DAYS = 21

export type Tier = 1 | 2 | null

/** Which tier a lead falls in, by arrival alone. Null means do not call. */
export function tierOf(leadCreatedAt: string | Date | null | undefined, now = Date.now()): Tier {
  if (!leadCreatedAt) return null
  const t = leadCreatedAt instanceof Date ? leadCreatedAt.getTime() : Date.parse(leadCreatedAt)
  if (!Number.isFinite(t)) return null
  const hours = (now - t) / 3_600_000
  if (hours < 0) return 1                       // clock skew: treat as brand new
  if (hours <= TIER1_WINDOW_HOURS) return 1
  const days = hours / 24
  if (days >= TIER2_START_DAYS && days <= MAX_LEAD_AGE_DAYS) return 2
  return null
}

// ─── How long ago the accident was ───────────────────────────────────────────

/* The GHL field "When did this accident happen?" (YKk0RFckpkrdvYTVVNkg).

   A RADIO, not a date, so the band is what the client said rather than
   something we can compute. Two things make reading it awkward:

   The stored values do not match the field's own options. GHL defines the
   picklist in Spanish — "En los últimos 30 días" and so on — while the form
   writes English: "In The Past 30 days", "Within The Past 12 Months". Of a
   thousand leads sampled, exactly one carried the Spanish spelling. So this
   matches on the digits, not on the sentence, and tolerates either language
   and any casing.

   Nothing is ever stored as "more than a year". Zero leads out of a thousand,
   and zero across every lead currently in either tier — so there is no third
   band to exclude, and a lead that somehow carries one is treated as 12
   months rather than silently dropped. */
export type AccidentBand = 'past_30_days' | 'past_12_months'

export const ACCIDENT_FIELD_ID = 'YKk0RFckpkrdvYTVVNkg'

/** Blank is read as the fresher band, which is what was asked for. */
export const DEFAULT_ACCIDENT_BAND: AccidentBand = 'past_30_days'

export function accidentBandOf(raw: string | null | undefined): AccidentBand {
  const s = String(raw ?? '')
    .normalize('NFKD').replace(/[̀-ͯ]/g, '')   // ultimos, not últimos
    .toLowerCase().trim()
  if (!s) return DEFAULT_ACCIDENT_BAND
  if (s.includes('30')) return 'past_30_days'
  if (s.includes('12')) return 'past_12_months'
  return 'past_12_months'
}

// ─── The ladder ──────────────────────────────────────────────────────────────

/* Four rungs now, where there were eight.

   A callback still outranks everything: a named rep promised a named person
   a time. Below it the tiers, and inside tier 2 the accident band. Gaps of
   100 so a rung can be inserted later without renumbering. */
export const RANK = {
  CALLBACK:        1000,
  TIER1:            900,
  TIER2_30_DAYS:    600,
  TIER2_12_MONTHS:  500,
} as const

/** The minimum shape the ladder needs to rank something. */
export interface Rankable {
  stage_name:      string | null
  is_callback:     boolean | null
  lead_created_at: string | null
  accident_band:   string | null
  due_from:        string | null
  due_until:       string | null
}

/* Below every real tier. A row that cannot be placed must not outrank one
   that can, and must not quietly inherit the top of tier 2. */
export const RANK_UNPLACEABLE = 0

export function rankOf(a: Rankable, now = Date.now()): number {
  if (a.is_callback) return RANK.CALLBACK
  const tier = tierOf(a.lead_created_at, now)
  if (tier === 1) return RANK.TIER1
  /* No arrival date, or an age outside both windows. tierOf answers null
     for both, and the old code fell straight through to the band check —
     so a row with no lead_created_at at all was ranked as a tier-2 lead
     with a 30-day accident, which is the second-highest rung in the
     system. Ninety-eight such rows were sitting in today's plan. */
  if (tier === null) return RANK_UNPLACEABLE
  return accidentBandOf(a.accident_band) === 'past_30_days'
    ? RANK.TIER2_30_DAYS
    : RANK.TIER2_12_MONTHS
}

/* What to show a rep for why this lead is in front of them.

   Three answers, and they are the three tiers of the queue — a rep looking
   at a row should be able to say which bucket it came out of without
   working it out from a date. The stage name is not the answer: every lead
   here is one of four stages and the stage is a filter, not a reason. */
export type QueueBucket = 'callback' | 'new_lead' | 'past_30_days' | 'past_12_months'

export type QueueBucketOrNone = QueueBucket | 'unplaceable'

export function bucketOf(a: Rankable, now = Date.now()): QueueBucketOrNone {
  if (a.is_callback) return 'callback'
  const tier = tierOf(a.lead_created_at, now)
  if (tier === 1) return 'new_lead'
  if (tier === null) return 'unplaceable'
  return accidentBandOf(a.accident_band) === 'past_30_days'
    ? 'past_30_days'
    : 'past_12_months'
}

export const BUCKET_LABEL: Record<QueueBucketOrNone, string> = {
  callback:       'Callback',
  new_lead:       'New lead · first 72h',
  past_30_days:   'Accident in past 30 days',
  past_12_months: 'Accident within 12 months',
  unplaceable:    'No arrival date — not called',
}

/* The same three, said in two words for a narrow column. */
export const BUCKET_SHORT: Record<QueueBucketOrNone, string> = {
  callback:       'Callback',
  new_lead:       'New lead',
  past_30_days:   'Past 30 days',
  past_12_months: 'Within 12 mo',
  unplaceable:    'No date',
}

export function rankLabel(a: Rankable, now = Date.now()): string {
  return BUCKET_LABEL[bucketOf(a, now)]
}

/** Is this slot open right now? */
export function inWindow(
  dueFrom: string | Date | null | undefined,
  dueUntil: string | Date | null | undefined,
  now = Date.now(),
): boolean {
  const f = dueFrom instanceof Date ? dueFrom.getTime() : Date.parse(String(dueFrom ?? ''))
  const u = dueUntil instanceof Date ? dueUntil.getTime() : Date.parse(String(dueUntil ?? ''))
  if (!Number.isFinite(f) || !Number.isFinite(u)) return false
  return now >= f && now < u
}

// ─── Ordering ────────────────────────────────────────────────────────────────

/* A lead that was just dialled is not dialled again for this long, whatever
   the schedule says. It matches the tier-1 beat, so the hardest-chased lead
   in the system sets the floor for everything else. Callbacks are exempt —
   a promised time is a promise. */
export const MIN_REDIAL_GAP_MS = 2 * 60 * 60 * 1000

export interface Sortable extends Rankable {
  id:               string
  contact_id:       string
  attempt_number:   number | null
  stage_changed_at: string | null
}

const ms = (v: string | null | undefined): number => {
  const t = Date.parse(String(v ?? ''))
  return Number.isFinite(t) ? t : 0
}

/* The one comparator. Most significant first:

     1. the ladder — callback, then tier 1, then tier 2 by accident band
     2. most recently arrived first
     3. a slot open now, over one that has passed
     4. never called, over already called
     5. waiting longest since their last call
     6. earliest unfinished attempt, then earliest slot

   Arrival now outranks the open-slot test, which is the shape of the new
   rules: tier 2 is a list worked from the top, and a lead's position in it
   is its arrival date. A slot that happens to be open does not promote a
   three-week-old lead over yesterday's. */
export function compare(
  a: Sortable,
  b: Sortable,
  lastDialed: Map<string, number>,
  now = Date.now(),
): number {
  const flag = (v: unknown) => (v ? 1 : 0)
  const aDialed = lastDialed.get(a.contact_id)
  const bDialed = lastDialed.get(b.contact_id)

  return (
    rankOf(b, now) - rankOf(a, now) ||
    (ms(b.lead_created_at) || ms(b.stage_changed_at)) - (ms(a.lead_created_at) || ms(a.stage_changed_at)) ||
    flag(inWindow(b.due_from, b.due_until, now)) - flag(inWindow(a.due_from, a.due_until, now)) ||
    (aDialed === undefined ? 0 : 1) - (bDialed === undefined ? 0 : 1) ||
    (aDialed ?? 0) - (bDialed ?? 0) ||
    (a.attempt_number ?? 0) - (b.attempt_number ?? 0) ||
    ms(a.due_from) - ms(b.due_from) ||
    String(a.id).localeCompare(String(b.id))
  )
}

/* Order whole leads, not loose rows.

   A lead carries several attempts for the day and only one of them — the
   earliest still unfinished — can actually be dialled. Ranking each row on
   its own put a lead's second attempt at position 5 while the first, the
   only servable one, sat at 93: the floor read position 5 and could not call
   it. The lead moves as a unit, its servable attempt decides where it lands,
   and counting down the list counts down real people. */
export function orderQueue<T extends Sortable & { status?: string | null }>(
  rows: T[],
  lastDialed: Map<string, number>,
  now = Date.now(),
): T[] {
  const groups = new Map<string, T[]>()
  for (const r of rows) {
    const key = r.is_callback ? `cb:${r.id}` : `c:${r.contact_id}`
    const g = groups.get(key)
    if (g) g.push(r)
    else groups.set(key, [r])
  }

  const ranked = [...groups.values()].map(g => {
    const byAttempt = [...g].sort((x, y) => (x.attempt_number ?? 0) - (y.attempt_number ?? 0))
    const head = byAttempt.find(r => r.status === 'pending') ?? byAttempt[0]
    return { head, rows: [head, ...byAttempt.filter(r => r !== head)] }
  })

  ranked.sort((x, y) => compare(x.head, y.head, lastDialed, now))
  return ranked.flatMap(r => r.rows)
}

/** Dialled too recently to dial again. Callbacks are promises, so exempt. */
export function dialedTooRecently(
  a: { contact_id: string; is_callback: boolean | null },
  lastDialed: Map<string, number>,
  now = Date.now(),
): boolean {
  if (a.is_callback) return false
  const last = lastDialed.get(a.contact_id)
  return last !== undefined && now - last < MIN_REDIAL_GAP_MS
}

// ─── Scheduling ──────────────────────────────────────────────────────────────

/* Tier 1's calling window, in Eastern.

   Eastern and not the lead's own zone, because this is a floor schedule
   rather than a politeness rule: the eight calls are the shift, and they
   have to mean the same hours for every rep whatever the lead's timezone.
   The eighth slot starts at 1am Eastern and the window closes at 3am
   Eastern, which is midnight Pacific — the end of the calling day on the
   west coast, where most of these leads are. Sixteen hours, eight calls. */
export const TIER1_TZ          = 'America/New_York'
export const TIER1_START_H     = 11      // 11am Eastern = 8am Pacific
export const TIER1_CALLS       = 8
export const TIER1_GAP_MINUTES = 120     // 8 × 2h = 16h: 11am ET → 3am ET = 12am PT

/* Tier 2's calling day, in the LEAD's local time.

   Here politeness is the rule: these are older leads worked down a list,
   and nobody is rung before 8:30 in the morning or after 8:30 at night
   wherever they live. */
export const DAY_START_H = 8,  DAY_START_M = 30
export const DAY_END_H   = 20, DAY_END_M   = 30

/** Tier 2 is a list, not a cadence: one call a day, available all day. */
export const TIER2_CALLS_PER_DAY = 1

/* Turn a wall-clock time in some timezone into the UTC instant it names.

   Formats a probe instant in the target zone, measures how far that is from
   the same numbers read as UTC, and shifts by the difference. Correct across
   daylight-saving boundaries, which a fixed offset is not. */
export function wallClockToUTC(dateStr: string, h: number, m: number, timezone: string): Date {
  const pad = (n: number) => String(n).padStart(2, '0')
  const probe = new Date(`${dateStr}T${pad(h)}:${pad(m)}:00Z`)
  const shown = new Intl.DateTimeFormat('en-US', {
    timeZone: timezone,
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false,
  }).format(probe)
  const [datePart, timePart] = shown.split(', ')
  const [mo, dy, yr] = datePart.split('/')
  const [hh, mi, ss] = timePart.split(':')
  const asUtc = Date.UTC(+yr, +mo - 1, +dy, +hh === 24 ? 0 : +hh, +mi, +ss)
  return new Date(probe.getTime() + (probe.getTime() - asUtc))
}

export interface Slot {
  dueFrom:   Date
  dueUntil:  Date
  dayEndsAt: Date
}

/* Today's calling slots for one lead. The tier decides the shape.

   TIER 1 — eight fixed slots, 11am Eastern on a two-hour beat, the last
   running to 1am Eastern the next morning. Fixed rather than counted from
   the lead's arrival: a lead that lands at 4pm joins the beat at 5pm and
   gets the rest of the day's slots, instead of starting its own private
   rhythm that nobody on the floor is working to.

   TIER 2 — one slot spanning the lead's whole local calling day. It is a
   list, and its order comes from the ladder, not from a time of day. */
export function slotsForDay(opts: {
  planDate:      string          // YYYY-MM-DD, Eastern
  timezone:      string          // the lead's own zone, for tier 2
  leadCreatedAt: Date | null
  now?:          Date
}): Slot[] {
  const { planDate, timezone, leadCreatedAt } = opts
  const now = opts.now ?? new Date()
  const tier = tierOf(leadCreatedAt, now.getTime())
  if (tier === null) return []

  if (tier === 1) {
    const first = wallClockToUTC(planDate, TIER1_START_H, 0, TIER1_TZ)
    const gapMs = TIER1_GAP_MINUTES * 60_000
    const end   = new Date(first.getTime() + TIER1_CALLS * gapMs)   // 1am Eastern
    const starts: Date[] = []
    for (let i = 0; i < TIER1_CALLS; i++) {
      const t = new Date(first.getTime() + i * gapMs)
      /* A lead that arrives at 4pm does not get the 11am and 1pm slots it
         was never present for — they would be planned already missed. */
      if (leadCreatedAt && t.getTime() < leadCreatedAt.getTime()) continue
      starts.push(t)
    }
    return starts.map((dueFrom, i) => ({
      dueFrom,
      dueUntil:  starts[i + 1] ?? end,
      dayEndsAt: end,
    }))
  }

  const dayStart = wallClockToUTC(planDate, DAY_START_H, DAY_START_M, timezone)
  const dayEnd   = wallClockToUTC(planDate, DAY_END_H,   DAY_END_M,   timezone)
  if (dayEnd <= dayStart) return []
  return [{ dueFrom: dayStart, dueUntil: dayEnd, dayEndsAt: dayEnd }]
}

/** The Eastern calendar date. Every plan_date in the system is one of these. */
export const QUEUE_TZ = 'America/New_York'
export function queueToday(now = new Date()): string {
  return now.toLocaleDateString('en-CA', { timeZone: QUEUE_TZ })
}

/** A slot as a rep reads it — lead-local, e.g. "2:10–4:10 PM PT". */
export function formatSlot(dueFrom: string, dueUntil: string, timezone: string): string {
  try {
    const t = (iso: string) => new Intl.DateTimeFormat('en-US', {
      timeZone: timezone, hour: 'numeric', minute: '2-digit', hour12: true,
    }).format(new Date(iso))
    const zone = new Intl.DateTimeFormat('en-US', { timeZone: timezone, timeZoneName: 'short' })
      .formatToParts(new Date()).find(p => p.type === 'timeZoneName')?.value ?? ''
    return `${t(dueFrom)}–${t(dueUntil)} ${zone}`.trim()
  } catch {
    return ''
  }
}
