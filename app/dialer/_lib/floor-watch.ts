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

/* The GHL window matches the dialer one, and always should: judging a rep
   on one clock while excusing them on a stricter one is what produced the
   early round of wrong nudges. Both moved 10 -> 15 minutes together. */
const RECENT_GHL_CALL_MS = 15 * 60 * 1000
const IDLE_MS            = 15 * 60 * 1000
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

   Three facts come back. `liveSince` is a call that has not ended, so the
   rep is busy right now. `lastEndedAt` is the most recent call that has
   ended. And `unattributedLive` is a live call GHL did not attach a user
   to — which is nobody's and everybody's, and is handled separately below.

   ─── Inbound calls carry no user ──────────────────────────────────────────

   Measured over 73 calls in three hours: all 71 outbound ones named a
   userId and both inbound ones named nobody. The conversation and the
   contact carry no assignee either, so an inbound call cannot be matched to
   the rep on it by any field GHL exposes.

   That is how Ziyad got tagged while on the phone with a prospect who had
   called him back. Since a live unattributed call could belong to any rep,
   the only honest response is to nudge nobody while one is up.

   ─── Keeping the request count sane ───────────────────────────────────────

   A page of 100 conversations now spans about 46 minutes, and reading the
   messages inside every one of them would be hundreds of requests every
   five minutes against a daily GHL quota this account has exhausted before.
   Two narrower passes instead:

     ends   conversations touched inside the excusal window, read in full,
            because a call that ended can be followed by an SMS and so is
            not always the last message.
     live   conversations across the whole horizon whose LAST message is a
            call — which every call still in progress is, by definition. */
export interface GhlActivity { liveSince: number | null; lastEndedAt: number | null }

export interface GhlFloor {
  byUser: Map<string, GhlActivity>
  /** Start time of the oldest live call GHL attached no user to, if any. */
  unattributedLive: number | null
}

async function recentGhlCallActivity(now: number): Promise<GhlFloor> {
  const out = new Map<string, GhlActivity>()
  let unattributedLive: number | null = null
  const headers = {
    Authorization: `Bearer ${(process.env.GHL_API_KEY ?? '').trim()}`,
    Version: '2021-07-28',
    Accept: 'application/json',
  }
  const horizon   = now - LIVE_CALL_MAX_MS
  /* A little wider than the excusal window so a call that ended just
     outside it is still seen rather than silently becoming "no GHL call". */
  const endWindow = now - (RECENT_GHL_CALL_MS + 5 * 60 * 1000)

  const note = (userId: string, patch: Partial<GhlActivity>) => {
    const cur = out.get(userId) ?? { liveSince: null, lastEndedAt: null }
    if (patch.liveSince   != null && (cur.liveSince   === null || patch.liveSince   < cur.liveSince))   cur.liveSince = patch.liveSince
    if (patch.lastEndedAt != null && (cur.lastEndedAt === null || patch.lastEndedAt > cur.lastEndedAt)) cur.lastEndedAt = patch.lastEndedAt
    out.set(userId, cur)
  }

  try {
    /* Page back far enough to cover the horizon. One page stopped reaching
       it as the floor got busier, which made any call older than about
       forty minutes invisible — exactly the long calls this check is for. */
    const convos: any[] = []
    let cursor: number | null = null
    for (let page = 0; page < 4; page++) {
      const url = `https://services.leadconnectorhq.com/conversations/search` +
        `?locationId=${LOCATION_ID}&limit=100&sortBy=last_message_date&sort=desc` +
        (cursor ? `&startAfterDate=${cursor}` : '')
      const res = await ghlFetch(url, { headers })
      if (!res.ok) { if (page === 0) return { byUser: out, unattributedLive }; break }
      const batch = (await res.json())?.conversations ?? []
      if (batch.length === 0) break
      convos.push(...batch.filter((c: any) => (c.lastMessageDate ?? 0) >= horizon))
      const oldest = batch[batch.length - 1]?.lastMessageDate ?? 0
      if (oldest < horizon) break
      cursor = oldest
    }

    const wanted = convos.filter((c: any) =>
      (c.lastMessageDate ?? 0) >= endWindow ||            // might hold a recent end
      String(c.lastMessageType) === 'TYPE_CALL',          // might be live
    )

    await Promise.all(wanted.map(async (c: any) => {
      const m = await ghlFetch(
        `https://services.leadconnectorhq.com/conversations/${c.id}/messages?limit=25`,
        { headers },
      )
      if (!m.ok) return
      let msgs = (await m.json())?.messages ?? []
      if (!Array.isArray(msgs)) msgs = msgs.messages ?? []
      for (const x of msgs) {
        if (x.messageType !== 'TYPE_CALL') continue
        const started = Date.parse(x.dateAdded ?? '')
        if (!Number.isFinite(started)) continue
        /* Conversations are selected by their LAST message, so they can
           hold calls from days ago. Without this clamp a rep's "last GHL
           call" could be dredged up from yesterday — one nudge told Ziyad
           his last call ended 1377 minutes ago. */
        if (started < horizon) continue

        const status = String(x.meta?.call?.status ?? x.status ?? '').toLowerCase()
        if (!TERMINAL_CALL_STATUSES.has(status)) {
          if (!x.userId) {
            if (unattributedLive === null || started < unattributedLive) unattributedLive = started
          } else {
            note(x.userId, { liveSince: started })
          }
          continue
        }
        if (!x.userId) continue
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
  return { byUser: out, unattributedLive }
}

export async function readFloor(now = Date.now()): Promise<{
  reps: RepState[]
  ghlAvailable: boolean
  /** Set when a live GHL call has no user on it — see recentGhlCallActivity. */
  unattributedLive: number | null
}> {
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
  let unattributedLive: number | null = null
  let ghlAvailable = true
  try {
    const floor = await recentGhlCallActivity(now)
    ghl = floor.byUser
    unattributedLive = floor.unattributedLive
  } catch { ghlAvailable = false }

  const clockedIn = new Set((open ?? []).map(r => r.profile_id))

  return {
    ghlAvailable,
    unattributedLive,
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
      else if (ghlRecent)      reason = `finished a GHL call in the last ${Math.round(RECENT_GHL_CALL_MS / 60000)} min`
      /* An inbound GHL call names no user, so a live one could be this
         rep's. Nudging through it is how somebody on the phone with a
         prospect gets told to get back on the dialer. */
      else if (unattributedLive !== null)
        reason = `an unattributed inbound call is live (${Math.max(1, Math.floor((now - unattributedLive) / 60000))} min) — can't tell whose`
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
