import { createClient } from '@supabase/supabase-js'
import { ghlFetch } from '@/lib/ghl-pipelines'

/* Who is on shift and not working, and who only looks that way.

   The floor runs on two phone systems. A rep might be idle on the dialer
   because they are on a GHL call instead, and the whole point of this check
   is to tell those apart before anybody is messaged about it.

   ─── What GHL can and cannot tell us ──────────────────────────────────────

   A call message carries a `status`, and it is written when the call
   STARTS, not when it ends. Across 374 sampled calls the vocabulary
   splits cleanly in two: `completed`, `no-answer`, `failed`, `busy` and
   `voicemail` are final, and every `completed` one carries a duration.
   `ringing` is the one non-terminal value, and it never has a duration —
   it is a call that has not finished yet.

   That distinction is the whole check. `dateAdded` is the call's START,
   so a finished call's end is `dateAdded + duration` — which is why the
   test below is on when a call ENDED rather than when it began. Judging
   on start time would nag a rep at the exact moment they put down a long
   call.

   A call still running has no duration to add, so it has no end to test.
   It is recognised by its status instead and excuses the rep outright,
   for as long as it is up. This used to be the monitor's worst bug: with
   `duration` null the arithmetic collapsed to `ended = started`, so a rep
   twenty minutes into a call read as a rep whose call ended twenty minutes
   ago — the longer they stayed on, the more idle they looked, which is
   precisely backwards. Camilo was tagged in his 21st minute on a live
   call that way.

   What is left is narrow: a call that started more than LIVE_CALL_MAX_MS
   ago and never reached a terminal status stops excusing anyone, because
   at that point the likelier explanation is a record GHL never closed. */

/* Who Emily watches.

   Named rather than derived from role = 'rep', because the two are not the
   same list and never will be: Karthik is an owner who happens to carry a
   rep row, and Faisal has no GHL user at all, so the call that would
   excuse him can never be seen and every quiet stretch would read as
   idleness. A monitor that is structurally unable to be right about
   somebody should not be pointed at them. */
export const MONITORED_REPS = ['pablo', 'camilo', 'ziyad', 'mauricio'] as const

/* The GHL window matches the dialer one. Two minutes was tighter than
   the ten a rep is judged on, which meant somebody who had made a GHL
   call eight minutes ago was still nudged for being quiet — judged on one
   clock and excused on a stricter one. */
const RECENT_GHL_CALL_MS = 10 * 60 * 1000
const IDLE_MS            = 10 * 60 * 1000
const LOCATION_ID        = 'AGAoUCwWTwc4Bqslwt9r'

/* Statuses that mean the call is over. Anything else — `ringing`, or a
   value GHL adds later — is treated as a call still in progress, which
   is the safe direction to be wrong in: an unknown status excuses a rep
   rather than accusing one. */
const TERMINAL_CALL_STATUSES = new Set([
  'completed', 'no-answer', 'failed', 'busy', 'voicemail', 'canceled', 'cancelled',
])

/* A call that has been live this long is almost certainly a record GHL
   never closed rather than a conversation still happening. Generous,
   because real calls here do run past twenty minutes. */
const LIVE_CALL_MAX_MS = 60 * 60 * 1000

function db() {
  return createClient(process.env.NEXT_PUBLIC_SUPABASE_URL!, process.env.SUPABASE_SERVICE_ROLE_KEY!)
}

export interface RepState {
  name:          string
  slackUserId:   string | null
  repIdentity:   string | null
  clockedIn:     boolean
  onDialerCall:  boolean
  lastDialerCallAt: number | null
  lastGhlCallEndedAt: number | null
  /** Start of a GHL call that has not ended yet, if there is one. */
  onGhlCallSince: number | null
  idleMs:        number | null
  /** True when nothing explains the silence and a nudge is warranted. */
  needsNudge:    boolean
  reason:        string
}

/* What each GHL user's phone has been doing recently.

   Two separate facts per rep, because they answer different questions:
   `liveSince` is a call that has not ended (they are busy right now), and
   `lastEndedAt` is the most recent call that has (they were busy a moment
   ago). A rep is excused by either one.

   One page of conversations sorted by last activity, then the call
   messages inside them. Conversations are only read when their last
   message is newer than the window, so a quiet floor costs one request. */
export interface GhlActivity { liveSince: number | null; lastEndedAt: number | null }

async function recentGhlCallActivity(now: number): Promise<Map<string, GhlActivity>> {
  const out = new Map<string, GhlActivity>()
  const headers = {
    Authorization: `Bearer ${(process.env.GHL_API_KEY ?? '').trim()}`,
    Version: '2021-07-28',
    Accept: 'application/json',
  }
  /* Wide enough to contain any call that could still be running, and to
     match the live-call cap above. */
  const horizon = now - LIVE_CALL_MAX_MS

  const note = (userId: string, patch: Partial<GhlActivity>) => {
    const cur = out.get(userId) ?? { liveSince: null, lastEndedAt: null }
    if (patch.liveSince   != null && (cur.liveSince   === null || patch.liveSince   < cur.liveSince))   cur.liveSince = patch.liveSince
    if (patch.lastEndedAt != null && (cur.lastEndedAt === null || patch.lastEndedAt > cur.lastEndedAt)) cur.lastEndedAt = patch.lastEndedAt
    out.set(userId, cur)
  }

  try {
    const res = await ghlFetch(
      `https://services.leadconnectorhq.com/conversations/search` +
      `?locationId=${LOCATION_ID}&limit=100&sortBy=last_message_date&sort=desc`,
      { headers },
    )
    if (!res.ok) return out
    const convos = ((await res.json())?.conversations ?? [])
      .filter((c: any) => (c.lastMessageDate ?? 0) >= horizon)

    /* A live call only moves its conversation to the top of this list once,
       when it starts — so a rep twenty minutes into one can sit well down
       the page on a busy floor. Reading 80 rather than 40 is what keeps
       the long calls, the ones this check exists for, inside the window. */
    await Promise.all(convos.slice(0, 80).map(async (c: any) => {
      const m = await ghlFetch(
        `https://services.leadconnectorhq.com/conversations/${c.id}/messages?limit=25`,
        { headers },
      )
      if (!m.ok) return
      let msgs = (await m.json())?.messages ?? []
      if (!Array.isArray(msgs)) msgs = msgs.messages ?? []
      for (const x of msgs) {
        if (x.messageType !== 'TYPE_CALL' || !x.userId) continue
        const started = Date.parse(x.dateAdded ?? '')
        if (!Number.isFinite(started)) continue

        const status = String(x.meta?.call?.status ?? x.status ?? '').toLowerCase()
        if (!TERMINAL_CALL_STATUSES.has(status)) {
          /* Still up. No duration exists yet, so there is no end to
             compute — record when it started and let it excuse the rep
             until it either finishes or ages out. */
          if (now - started <= LIVE_CALL_MAX_MS) note(x.userId, { liveSince: started })
          continue
        }
        /* `dateUpdated` is when the record was closed, which is the hangup
           itself. Preferred over `dateAdded + duration` because `dateAdded`
           is when the phone STARTED RINGING and `duration` counts only talk
           time — so the sum lands early by however long it rang, measured at
           18s and 22s on two observed calls. Erring early is the wrong
           direction here: it ages a rep's last call faster than reality and
           brings a nudge forward. */
        const dur    = Number(x.meta?.call?.duration ?? 0) * 1000
        const closed = Date.parse(x.dateUpdated ?? '')
        const summed = started + (Number.isFinite(dur) ? dur : 0)
        note(x.userId, {
          lastEndedAt: Number.isFinite(closed) && closed >= summed ? closed : summed,
        })
      }
    }))
  } catch (err) {
    /* GHL being unreachable must not turn into a floor full of nudges.
       An empty map means nobody is excused by GHL, so the caller treats
       the whole check as unavailable rather than as evidence of idleness. */
    console.error('[floor-watch] GHL lookup failed', err)
    throw err
  }
  return out
}

export async function readFloor(now = Date.now()): Promise<{ reps: RepState[]; ghlAvailable: boolean }> {
  const sb = db()
  const today = new Date(now).toLocaleDateString('en-CA', { timeZone: 'America/New_York' })

  const [{ data: profiles }, { data: users }, { data: open }, { data: calls }] = await Promise.all([
    sb.from('profiles').select('id, name, slack_user_id, ghl_user_ids').eq('role', 'rep'),
    sb.from('dialer_users').select('twilio_identity, name, active').eq('active', true),
    sb.from('time_entries').select('profile_id').eq('date', today).is('clock_out', null),
    sb.from('dialer_calls')
      .select('rep_identity, call_status, started_at')
      .gte('started_at', new Date(now - 60 * 60 * 1000).toISOString()),
  ])

  let ghl = new Map<string, GhlActivity>()
  let ghlAvailable = true
  try { ghl = await recentGhlCallActivity(now) } catch { ghlAvailable = false }

  const clockedIn = new Set((open ?? []).map(r => r.profile_id))

  return {
    ghlAvailable,
    reps: (profiles ?? [])
      .filter((p: any) => MONITORED_REPS.includes(String(p.name).trim().toLowerCase() as any))
      .map((p: any) => {
      const identity = (users ?? []).find((u: any) =>
        String(u.twilio_identity).toLowerCase() === String(p.name).trim().toLowerCase(),
      )?.twilio_identity ?? null

      const mine = (calls ?? []).filter((c: any) => c.rep_identity === identity)
      const onCall = mine.some((c: any) => c.call_status === 'in-progress')
      const lastDial = mine.reduce((max: number | null, c: any) => {
        const t = Date.parse(c.started_at ?? '')
        return Number.isFinite(t) && (max === null || t > max) ? t : max
      }, null as number | null)

      /* A rep can hold more than one GHL user id; take the most recent
         end and the earliest live call across all of them. */
      const mineGhl = (p.ghl_user_ids ?? []).map((id: string) => ghl.get(id)).filter(Boolean) as GhlActivity[]
      const ghlEnded = mineGhl.reduce((max: number | null, a) =>
        a.lastEndedAt !== null && (max === null || a.lastEndedAt > max) ? a.lastEndedAt : max, null as number | null)
      const ghlLiveSince = mineGhl.reduce((min: number | null, a) =>
        a.liveSince !== null && (min === null || a.liveSince < min) ? a.liveSince : min, null as number | null)

      const isClockedIn = clockedIn.has(p.id)
      const idleMs = lastDial === null ? null : now - lastDial
      const ghlRecent = ghlEnded !== null && now - ghlEnded <= RECENT_GHL_CALL_MS

      let needsNudge = false
      let reason = ''
      if (!isClockedIn)        reason = 'not clocked in'
      else if (onCall)         reason = 'on a dialer call'
      /* Tested before the "finished recently" rule: a call in its 21st
         minute is the case that used to be read as idleness, and it is
         also the least excusable moment to interrupt somebody. */
      else if (ghlLiveSince !== null)
        reason = `on a GHL call now (${Math.max(1, Math.floor((now - ghlLiveSince) / 60000))} min)`
      else if (ghlRecent)      reason = 'finished a GHL call in the last 10 min'
      else if (!ghlAvailable)  reason = 'GHL unreachable — not judging'
      else if (idleMs === null) { needsNudge = true; reason = 'clocked in, no calls at all today' }
      else if (idleMs >= IDLE_MS) {
        needsNudge = true
        reason = `no dialer call for ${Math.floor(idleMs / 60000)} min`
      } else {
        reason = `dialled ${Math.floor((idleMs ?? 0) / 60000)} min ago`
      }

      return {
        name: p.name,
        slackUserId: p.slack_user_id ?? null,
        repIdentity: identity,
        clockedIn: isClockedIn,
        onDialerCall: onCall,
        lastDialerCallAt: lastDial,
        lastGhlCallEndedAt: ghlEnded,
        onGhlCallSince: ghlLiveSince,
        idleMs,
        needsNudge,
        reason,
      }
    }),
  }
}
