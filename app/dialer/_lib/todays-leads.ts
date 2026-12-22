import { ghlFetch } from '@/lib/ghl-pipelines'
import { isCallableStage } from './queue-rules'

/* The fresh-lead board.

   Three days, one per tab, each holding every callable lead that arrived
   inside that Eastern calendar day — oldest first, because the oldest lead
   on a day's list is the one closest to going cold.

   This deliberately does NOT go through the queue. The queue decides who
   calls what and in which order, holds leads exclusively for one rep, and
   rations tier 1 to eight attempts on a two-hour beat. This board is the
   opposite: the whole day's arrivals, visible to everyone, called in list
   order by whoever is free. The only thing the two share is which stages
   count as callable.

   ─── Why the sweep is cheap ───────────────────────────────────────────────

   /opportunities/search returns newest-first by createdAt, so a day's
   leads are a prefix of the pipeline rather than something to be found by
   scanning it. Paging stops at the first lead older than the window. Stage
   is filtered here rather than in the query — one paged request per
   pipeline beats one per pipeline AND stage, and the stage set is small. */

const LOCATION_ID = 'AGAoUCwWTwc4Bqslwt9r'
const TZ = 'America/New_York'

/* Same five pipelines the queue sweeps. Kept as its own list rather than
   imported: the queue's copy carries scheduling fields (timezones, language
   gating) that mean nothing here, and the two are free to diverge. */
const PIPELINES = [
  { id: 'yMqNixSnChC5lcGQXA1g', firm: 'lhp', lang: 'en' },
  { id: 'r1AsAtC7lzwO9ybtkQlA', firm: 'lhp', lang: 'es' },
  { id: '0tBzhg0eGSNKL870y3yV', firm: 'jm',  lang: 'en' },
  { id: 'kASvZyZcX3mI2ipnLB5v', firm: 'blg', lang: 'en' },
  { id: 'wXgkT5jCY9cOzY6QAUGG', firm: 'dkl', lang: 'en' },
]

/** How many days back the board offers. Today, yesterday, the day before. */
export const MAX_DAY_OFFSET = 2

export interface FreshLead {
  contactId:   string
  opportunityId: string
  name:        string
  phone:       string
  firm:        string
  lang:        string
  stage:       string
  createdAt:   string          // ISO, when the lead arrived
}

export interface DayWindow {
  /** 0 = today, 1 = yesterday, 2 = the day before. */
  offset: number
  /** The Eastern calendar date the window covers, YYYY-MM-DD. */
  date:   string
  label:  string
  startMs: number
  endMs:   number
}

/* Midnight Eastern for a given offset, resolved through Intl so the
   boundary survives daylight saving rather than assuming -05:00. */
export function dayWindow(offset: number, now = Date.now()): DayWindow {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit',
  }).formatToParts(new Date(now))
  const get = (t: string) => Number(parts.find(p => p.type === t)?.value ?? '0')

  /* Walk back whole days in UTC from today's Eastern date at noon — noon
     rather than midnight so a DST shift can never move the date itself. */
  const anchor = Date.UTC(get('year'), get('month') - 1, get('day'), 12)
  const target = new Date(anchor - offset * 86400000)
  const date = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'UTC', year: 'numeric', month: '2-digit', day: '2-digit',
  }).format(target)

  const startMs = easternMidnight(date)
  const endMs   = startMs + nextDayLength(date)

  const label = offset === 0 ? 'Today' : offset === 1 ? 'Yesterday'
    : new Intl.DateTimeFormat('en-US', { timeZone: TZ, weekday: 'long' }).format(new Date(startMs + 43200000))

  return { offset, date, label, startMs, endMs }
}

/** Epoch ms of 00:00 Eastern on a YYYY-MM-DD date. */
function easternMidnight(date: string): number {
  const [y, m, d] = date.split('-').map(Number)
  /* Guess at UTC midnight, then correct by the zone's offset at that
     instant. One correction is enough: the offset only changes at 2am
     local, and the result lands at 00:00. */
  const guess = Date.UTC(y, m - 1, d, 0, 0, 0)
  const offsetMin = zoneOffsetMinutes(guess)
  return guess + offsetMin * 60000
}

/** Minutes to ADD to a UTC instant to express it as Eastern wall time, negated. */
function zoneOffsetMinutes(ms: number): number {
  const dtf = new Intl.DateTimeFormat('en-US', {
    timeZone: TZ, hour12: false,
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit',
  })
  const p = dtf.formatToParts(new Date(ms))
  const g = (t: string) => Number(p.find(x => x.type === t)?.value ?? '0')
  const asUTC = Date.UTC(g('year'), g('month') - 1, g('day'), g('hour') % 24, g('minute'), g('second'))
  return (ms - asUTC) / 60000
}

/** Length of the Eastern day starting at `date` — 23, 24 or 25 hours. */
function nextDayLength(date: string): number {
  const [y, m, d] = date.split('-').map(Number)
  const next = new Date(Date.UTC(y, m - 1, d + 1, 12))
  const nextDate = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'UTC', year: 'numeric', month: '2-digit', day: '2-digit',
  }).format(next)
  return easternMidnight(nextDate) - easternMidnight(date)
}

function headers() {
  return {
    Authorization: `Bearer ${(process.env.GHL_API_KEY ?? '').trim()}`,
    Version: '2021-07-28',
    Accept: 'application/json',
  }
}

/* Stage id -> name, for every pipeline at once. One request, cached for the
   life of the server process: stage names change about once a quarter. */
let stageNames: Map<string, string> | null = null
let stageNamesAt = 0
const STAGE_TTL = 10 * 60 * 1000

async function stageNameMap(): Promise<Map<string, string>> {
  if (stageNames && Date.now() - stageNamesAt < STAGE_TTL) return stageNames
  const map = new Map<string, string>()
  const res = await ghlFetch(
    `https://services.leadconnectorhq.com/opportunities/pipelines?locationId=${LOCATION_ID}`,
    { headers: headers() },
  )
  if (res.ok) {
    for (const p of ((await res.json())?.pipelines ?? [])) {
      for (const st of (p.stages ?? [])) map.set(st.id, st.name)
    }
    stageNames = map
    stageNamesAt = Date.now()
  }
  return stageNames ?? map
}

function phoneOf(contact: any): string {
  return contact?.phone
    ?? (contact?.phones?.find((p: any) => p.type === 'mobile') ?? contact?.phones?.[0])?.number
    ?? ''
}

/* One pipeline's share of a day. Pages newest-first and stops as soon as a
   lead older than the window appears, so a quiet day costs one request. */
async function sweepPipeline(
  pipeline: typeof PIPELINES[number],
  win: DayWindow,
  stages: Map<string, string>,
): Promise<FreshLead[]> {
  const out: FreshLead[] = []
  let startAfter: string | null = null
  let startAfterId: string | null = null

  for (let page = 0; page < 25; page++) {
    const url = new URL('https://services.leadconnectorhq.com/opportunities/search')
    url.searchParams.set('location_id', LOCATION_ID)
    url.searchParams.set('pipeline_id', pipeline.id)
    url.searchParams.set('limit', '100')
    if (startAfter)   url.searchParams.set('startAfter',   startAfter)
    if (startAfterId) url.searchParams.set('startAfterId', startAfterId)

    const res = await ghlFetch(url.toString(), { headers: headers() })
    if (!res.ok) {
      console.error('[todays-leads] GHL %d on %s — list may be short', res.status, pipeline.firm)
      break
    }
    const data = await res.json()
    const opps = data.opportunities ?? []
    if (opps.length === 0) break

    let reachedOlder = false
    for (const opp of opps) {
      const created = Date.parse(opp.createdAt ?? '')
      if (!Number.isFinite(created)) continue
      if (created < win.startMs) { reachedOlder = true; continue }
      if (created >= win.endMs) continue          // newer than the window (future tabs)

      const stage = stages.get(opp.pipelineStageId) ?? ''
      if (!isCallableStage(stage)) continue

      const contact = opp.contact ?? {}
      const phone = phoneOf(contact)
      if (!phone || !opp.contactId) continue

      out.push({
        contactId:     opp.contactId,
        opportunityId: opp.id,
        name:          contact.name || contact.firstName || 'Unknown',
        phone,
        firm:          pipeline.firm,
        lang:          pipeline.lang,
        stage,
        createdAt:     opp.createdAt,
      })
    }

    if (reachedOlder) break
    const last = opps[opps.length - 1]
    startAfter   = String(data.meta?.startAfter ?? last.createdAt ?? '')
    startAfterId = String(data.meta?.startAfterId ?? last.id ?? '')
    if (!startAfterId) break
  }
  return out
}

/* Short cache. Several reps watching the same board should not each cost a
   full sweep, and a lead that arrived twenty seconds ago can wait twenty
   more to appear. */
const cache = new Map<string, { at: number; leads: FreshLead[] }>()
const CACHE_TTL = 45 * 1000

export async function freshLeads(offset: number, now = Date.now()): Promise<{
  window: DayWindow
  leads: FreshLead[]
  cached: boolean
}> {
  const win = dayWindow(offset, now)
  const hit = cache.get(win.date)
  if (hit && now - hit.at < CACHE_TTL) return { window: win, leads: hit.leads, cached: true }

  const stages = await stageNameMap()
  const batches = await Promise.all(PIPELINES.map(p => sweepPipeline(p, win, stages)))

  /* Oldest first. One contact can hold opportunities in more than one
     pipeline; the board shows the earliest, since that is the arrival the
     list order is about. */
  const seen = new Set<string>()
  const leads = batches.flat()
    .sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt))
    .filter(l => (seen.has(l.contactId) ? false : (seen.add(l.contactId), true)))

  cache.set(win.date, { at: now, leads })
  return { window: win, leads, cached: false }
}

/* ─── Who is on a lead right now, counting GHL ──────────────────────────────

   The board's live indicator cannot be built from dialer_calls alone. Most
   calling happens in GHL — one rep placed 137 calls there in a day — so a
   row worked from GHL would read as untouched and two reps would meet on it.

   Doing this the obvious way is too expensive to poll: finding a live call
   means reading the call messages inside each conversation, and a page of
   conversations covers barely two hours on a busy floor.

   The list endpoint makes it cheap. It carries `contactId`,
   `lastMessageType` and `lastMessageDate` without any message fetch at all,
   and a call in progress is by definition the conversation's last message.
   So: one request to find the handful of board contacts whose last message
   is a recent call, then a message fetch for only those. Usually none. */

const TERMINAL_CALL_STATUSES = new Set([
  'completed', 'no-answer', 'failed', 'busy', 'voicemail', 'canceled', 'cancelled',
])

/** How recent a conversation's last message must be to be worth opening. */
const LIVE_HORIZON_MS = 60 * 60 * 1000

export interface GhlLiveCall { userId: string | null; startedAt: number }

let ghlUsers: Map<string, string> | null = null
let ghlUsersAt = 0

/** GHL user id -> display name, cached for ten minutes. */
async function ghlUserNames(): Promise<Map<string, string>> {
  if (ghlUsers && Date.now() - ghlUsersAt < STAGE_TTL) return ghlUsers
  const map = new Map<string, string>()
  const res = await ghlFetch(
    `https://services.leadconnectorhq.com/users/?locationId=${LOCATION_ID}`,
    { headers: headers() },
  )
  if (res.ok) {
    for (const u of ((await res.json())?.users ?? [])) {
      map.set(u.id, String(u.name ?? u.email ?? '').split(' ')[0] || 'GHL')
    }
    ghlUsers = map
    ghlUsersAt = Date.now()
  }
  return ghlUsers ?? map
}

export async function ghlLiveCalls(
  contactIds: string[],
  now = Date.now(),
): Promise<Map<string, { rep: string; startedAt: number }>> {
  const out = new Map<string, { rep: string; startedAt: number }>()
  if (contactIds.length === 0) return out
  const wanted = new Set(contactIds)

  try {
    const res = await ghlFetch(
      `https://services.leadconnectorhq.com/conversations/search` +
      `?locationId=${LOCATION_ID}&limit=100&sortBy=last_message_date&sort=desc`,
      { headers: headers() },
    )
    if (!res.ok) return out

    const candidates = ((await res.json())?.conversations ?? []).filter((c: any) =>
      wanted.has(String(c.contactId)) &&
      String(c.lastMessageType) === 'TYPE_CALL' &&
      (c.lastMessageDate ?? 0) >= now - LIVE_HORIZON_MS,
    )
    if (candidates.length === 0) return out

    const names = await ghlUserNames()

    await Promise.all(candidates.map(async (c: any) => {
      const m = await ghlFetch(
        `https://services.leadconnectorhq.com/conversations/${c.id}/messages?limit=5`,
        { headers: headers() },
      )
      if (!m.ok) return
      let msgs = (await m.json())?.messages ?? []
      if (!Array.isArray(msgs)) msgs = msgs.messages ?? []

      /* Newest call first; only the newest one can still be running. */
      const call = msgs
        .filter((x: any) => x.messageType === 'TYPE_CALL')
        .sort((a: any, b: any) => Date.parse(b.dateAdded ?? '') - Date.parse(a.dateAdded ?? ''))[0]
      if (!call) return

      const status = String(call.meta?.call?.status ?? call.status ?? '').toLowerCase()
      if (TERMINAL_CALL_STATUSES.has(status)) return       // finished, not live

      const started = Date.parse(call.dateAdded ?? '')
      if (!Number.isFinite(started) || now - started > LIVE_HORIZON_MS) return

      out.set(String(c.contactId), {
        rep: names.get(call.userId) ?? 'GHL',
        startedAt: started,
      })
    }))
  } catch (err) {
    console.error('[todays-leads] GHL live-call lookup failed', err)
  }
  return out
}
