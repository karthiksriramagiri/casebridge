import { createClient } from '@supabase/supabase-js'
import { ghlFetch } from '@/lib/ghl-pipelines'

/* Who is on shift and not working, and who only looks that way.

   The floor runs on two phone systems. A rep might be idle on the dialer
   because they are on a GHL call instead, and the whole point of this check
   is to tell those apart before anybody is messaged about it.

   ─── What GHL can and cannot tell us ──────────────────────────────────────

   GHL has no in-progress call state. Of 108 calls sampled across a day,
   every one read `completed` or `no-answer` — a call appears in the
   conversation only once it has ended. So "is this rep on a call right
   now" is not a question GHL answers.

   What it does carry is `dateAdded`, which is the call's START, plus a
   duration. A twenty-minute call that ended a minute ago therefore shows
   up with a start time twenty minutes old. That is why the check below
   tests when a call ENDED rather than when it started: judging on start
   time would nag a rep the moment they put down a long call, which is the
   worst possible moment to do it.

   The gap that remains: a rep eight minutes into a twenty-minute call has
   nothing in GHL at all, and will be counted idle. The 2-minute window is
   deliberate and narrow, so this will happen. It is the known cost of GHL
   not reporting live calls, and the reason the message asks rather than
   accuses. */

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
  idleMs:        number | null
  /** True when nothing explains the silence and a nudge is warranted. */
  needsNudge:    boolean
  reason:        string
}

/* Every GHL call that finished recently, by GHL user id.

   One page of conversations sorted by last activity, then the call
   messages inside them. Conversations are only read when their last
   message is newer than the window, so a quiet floor costs one request. */
async function recentGhlCallEnds(now: number): Promise<Map<string, number>> {
  const out = new Map<string, number>()
  const headers = {
    Authorization: `Bearer ${(process.env.GHL_API_KEY ?? '').trim()}`,
    Version: '2021-07-28',
    Accept: 'application/json',
  }
  /* Wide enough to contain any call that could still be running. A call
     that started 90 minutes ago and is still up would be missed, but at
     that length the rep is plainly working and somebody will know. */
  const horizon = now - 90 * 60 * 1000

  try {
    const res = await ghlFetch(
      `https://services.leadconnectorhq.com/conversations/search` +
      `?locationId=${LOCATION_ID}&limit=100&sortBy=last_message_date&sort=desc`,
      { headers },
    )
    if (!res.ok) return out
    const convos = ((await res.json())?.conversations ?? [])
      .filter((c: any) => (c.lastMessageDate ?? 0) >= horizon)

    await Promise.all(convos.slice(0, 40).map(async (c: any) => {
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
        const dur = Number((x.meta?.call?.duration ?? 0)) * 1000
        const ended = started + dur
        const prev = out.get(x.userId) ?? 0
        if (ended > prev) out.set(x.userId, ended)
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

  let ghl = new Map<string, number>()
  let ghlAvailable = true
  try { ghl = await recentGhlCallEnds(now) } catch { ghlAvailable = false }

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

      const ghlEnded = (p.ghl_user_ids ?? []).reduce((max: number | null, id: string) => {
        const t = ghl.get(id)
        return t !== undefined && (max === null || t > max) ? t : max
      }, null as number | null)

      const isClockedIn = clockedIn.has(p.id)
      const idleMs = lastDial === null ? null : now - lastDial
      const ghlRecent = ghlEnded !== null && now - ghlEnded <= RECENT_GHL_CALL_MS

      let needsNudge = false
      let reason = ''
      if (!isClockedIn)        reason = 'not clocked in'
      else if (onCall)         reason = 'on a dialer call'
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
        idleMs,
        needsNudge,
        reason,
      }
    }),
  }
}
