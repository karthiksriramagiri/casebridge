import { createClient } from '@supabase/supabase-js'
import { readFloor } from './floor-watch'

/* What Emily is allowed to look up.

   Read-only, and narrow on purpose. Every tool here answers a question a
   rep or a manager actually asks in Slack; nothing writes, and nothing
   reaches outside the floor's own data. A monitoring bot that can also
   change things is a much larger thing to trust. */

function db() {
  return createClient(process.env.NEXT_PUBLIC_SUPABASE_URL!, process.env.SUPABASE_SERVICE_ROLE_KEY!)
}

const EASTERN = 'America/New_York'
const today = () => new Date().toLocaleDateString('en-CA', { timeZone: EASTERN })

export const TOOL_DEFS = [
  {
    name: 'get_floor_state',
    description:
      "Who is clocked in right now, who is on a call, and who looks idle. " +
      "Use for 'who is working', 'is anyone slacking', 'what does the floor look like'.",
    input_schema: { type: 'object' as const, properties: {}, required: [] },
  },
  {
    name: 'get_rep_calls',
    description:
      "Call counts and dispositions for one rep over the last N days. " +
      "Use for 'how many calls have I made', 'how did X do yesterday'.",
    input_schema: {
      type: 'object' as const,
      properties: {
        rep: { type: 'string', description: 'Rep name, e.g. pablo' },
        days: { type: 'number', description: 'Days back, default 1 (today only)' },
      },
      required: ['rep'],
    },
  },
  {
    name: 'get_timeclock',
    description: "Clock in/out and hours for one rep today. Use for 'what time did X start', 'how long have I been on'.",
    input_schema: {
      type: 'object' as const,
      properties: { rep: { type: 'string' } },
      required: ['rep'],
    },
  },
  {
    name: 'create_reminder',
    description:
      "Set a reminder for the person asking. Resolve the time yourself into an " +
      "absolute ISO-8601 timestamp WITH timezone offset — the stored value is never " +
      "re-interpreted, so a wrong parse fires at the wrong time. Assume US Eastern " +
      "unless the rep says otherwise, and assume the next occurrence of a bare time.",
    input_schema: {
      type: 'object' as const,
      properties: {
        task: { type: 'string', description: "What to remind them about, in their words" },
        due_at: { type: 'string', description: 'ISO-8601 with offset, e.g. 2026-12-22T15:00:00-05:00' },
      },
      required: ['task', 'due_at'],
    },
  },
] as const

export interface ToolContext { slackUserId: string; channelId: string; threadTs?: string }

export async function runTool(name: string, input: any, ctx: ToolContext): Promise<string> {
  const sb = db()

  if (name === 'get_floor_state') {
    const { reps, ghlAvailable } = await readFloor()
    return JSON.stringify({
      ghlAvailable,
      reps: reps.map(r => ({
        name: r.name, clockedIn: r.clockedIn, onCall: r.onDialerCall,
        minutesSinceLastCall: r.idleMs === null ? null : Math.floor(r.idleMs / 60000),
        /* Called out separately from `status` so she answers "is Camilo on
           a call?" with the fact rather than by parsing her own prose. */
        onGhlCallForMinutes: r.onGhlCallSince === null
          ? null : Math.max(1, Math.floor((Date.now() - r.onGhlCallSince) / 60000)),
        status: r.reason,
      })),
    })
  }

  if (name === 'get_rep_calls') {
    const days = Math.min(30, Math.max(1, Number(input.days) || 1))
    const since = new Date(Date.now() - days * 86400000).toISOString()
    const { data } = await sb.from('dialer_calls')
      .select('disposition, duration, started_at')
      .ilike('rep_identity', String(input.rep).trim())
      .gte('started_at', since)
    const rows = data ?? []
    const byDisp: Record<string, number> = {}
    for (const r of rows) byDisp[String(r.disposition ?? 'none')] = (byDisp[String(r.disposition ?? 'none')] ?? 0) + 1
    return JSON.stringify({
      rep: input.rep, days, total: rows.length,
      connected: rows.filter(r => (r.duration ?? 0) >= 20).length,
      byDisposition: byDisp,
    })
  }

  if (name === 'get_timeclock') {
    const { data: p } = await sb.from('profiles')
      .select('id, name').ilike('name', String(input.rep).trim()).maybeSingle()
    if (!p) return JSON.stringify({ error: `No rep named ${input.rep}` })
    const { data: entries } = await sb.from('time_entries')
      .select('clock_in, clock_out').eq('profile_id', p.id).eq('date', today())
    const rows = entries ?? []
    const openNow = rows.some(e => !e.clock_out)
    const hours = rows.reduce((s, e) => {
      const a = Date.parse(e.clock_in), b = e.clock_out ? Date.parse(e.clock_out) : Date.now()
      return s + (Number.isFinite(a) && b > a ? (b - a) / 3600000 : 0)
    }, 0)
    return JSON.stringify({
      rep: p.name, date: today(), clockedInNow: openNow,
      sessions: rows.length, hoursToday: Math.round(hours * 100) / 100,
    })
  }

  if (name === 'create_reminder') {
    const due = new Date(String(input.due_at))
    if (!Number.isFinite(due.getTime())) return JSON.stringify({ error: 'Could not read that time' })
    /* Refused rather than fired immediately. A reminder parsed into the
       past is a misread, and firing it at once hides the mistake. */
    if (due.getTime() < Date.now() - 60_000) {
      return JSON.stringify({ error: 'That time is in the past — ask them to confirm when they meant.' })
    }
    const { error } = await sb.from('dialer_reminders').insert({
      slack_user_id: ctx.slackUserId,
      raw_text: String(input.task),
      task: String(input.task),
      due_at: due.toISOString(),
      channel_id: ctx.channelId,
      thread_ts: ctx.threadTs ?? null,
    })
    if (error) return JSON.stringify({ error: error.message })
    return JSON.stringify({
      ok: true,
      confirmedFor: due.toLocaleString('en-US', { timeZone: EASTERN, dateStyle: 'medium', timeStyle: 'short' }) + ' ET',
    })
  }

  return JSON.stringify({ error: `Unknown tool ${name}` })
}
