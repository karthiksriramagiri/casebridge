import type { RepState } from './floor-watch'

/* Emily's voice: direct, not warm.

   She states what she measured and what she expects. No softeners, no
   apology for asking. The reason is not bluntness for its own sake — a
   message that opens with "everything alright?" invites a conversation,
   and this is not one. It is a prompt to get back on the dialer.

   What she must keep is the SIGNAL. "You're slow" can only be resented;
   "no calls for 14 min, clocked in, nothing in GHL" can be checked, and
   argued with. Naming the evidence is what keeps a blunt message fair.

   She can now see a GHL call that is still running, so she no longer
   fires at a rep in the middle of one — the case that produced her worst
   message to date. The hedging below stays anyway: being able to see a
   live call is not the same as seeing everything a rep might be doing. */

const CHANNEL = (process.env.SLACK_HR_CHANNEL ?? '').trim()
const TOKEN   = (process.env.SLACK_HR_BOT_TOKEN ?? '').trim()

export function nudgeText(rep: RepState): string {
  const who = rep.slackUserId ? `<@${rep.slackUserId}>` : rep.name
  const mins = rep.idleMs === null ? null : Math.floor(rep.idleMs / 60000)

  /* Name the dialer. "I haven't seen a call from you in 26 min" followed
     by "your last GHL call ended 10 min ago" reads as a contradiction —
     two numbers for what sounds like the same thing — and the rep's first
     reply is to point at the 10 rather than to answer. The gap she is
     measuring is dialer silence specifically, so the sentence has to say
     dialer, which also makes the GHL line beside it an addition rather
     than a rebuttal. */
  const quiet = mins === null
    ? "you haven't made a call on the dialer at all today"
    : `it's been ${mins} min since your last call on the dialer`

  /* What GHL says, in the rep's favour wherever possible.

     Stated as an observation about what SHE can see, never as a verdict
     on what they were doing. Naming the last call shows the working and
     makes the message arguable rather than accusatory — a rep who was
     genuinely busy can point at the thing she got wrong. */
  /* Only worth saying if it is recent. The scan reads whole conversations,
     which can hold calls from days back, and quoting one produced "your
     last GHL call ended 1377 min ago" — true, useless, and it made the
     whole message look broken. Anything beyond an hour is simply not
     mentioned. */
  const ghlMins = rep.lastGhlCallEndedAt === null
    ? null : Math.floor((Date.now() - rep.lastGhlCallEndedAt) / 60000)
  const ghl = ghlMins !== null && ghlMins <= 60
    ? ` Your last GHL call ended ${ghlMins} min ago.`
    : ' I\'m not seeing a recent GHL call either.'

  /* Question first, instruction second. The order matters: asking after
     telling reads as rhetorical, and a rep who was genuinely busy has
     nowhere to put the answer. The instruction itself is not softened —
     the question is there to catch the case where she is wrong, not to
     make the expectation negotiable. */
  return `${who} ${quiet} and you're clocked in.${ghl} What are you working on at the moment? Please get back on the dialer now.`
}

/* Quiet hours.

   Nothing is posted between 12:30am and 11am Eastern. The floor genuinely
   runs past midnight — reps were dialling at 11:47pm tonight — so this is
   not an empty window, and a rep still working through it will not be
   chased. That is the intended trade: a nudge at 2am reaches somebody who
   has finished for the night far more often than somebody who is slacking,
   and the channel wakes everybody else up for nothing either way.

   11am is where the calling day starts, not where the first rep clocks
   in — TIER1_START_H in queue-rules opens the first call cycle at the
   same hour. A rep who signs in at 9am has an hour of list and inbox work
   in front of them, and chasing them off it to make calls the queue has
   not released yet would be asking for the wrong thing.

   Computed through Intl rather than a fixed -5 offset so the boundary
   stays put across daylight saving. */
export const QUIET_START_MIN = 0 * 60 + 30      // 12:30am ET
export const QUIET_END_MIN   = 11 * 60          // 11:00am ET

export function inQuietHours(now: number = Date.now()): boolean {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/New_York',
    hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).formatToParts(new Date(now))
  const h = Number(parts.find(p => p.type === 'hour')?.value ?? '0')
  const m = Number(parts.find(p => p.type === 'minute')?.value ?? '0')
  const mins = h * 60 + m
  return mins >= QUIET_START_MIN && mins < QUIET_END_MIN
}

export interface PostResult { ok: boolean; ts?: string; error?: string }

/** Post as Emily. Returns the message ts so a reply can be threaded to it. */
export async function postAsEmily(text: string, threadTs?: string): Promise<PostResult> {
  if (!TOKEN)   return { ok: false, error: 'SLACK_HR_BOT_TOKEN not set' }
  if (!CHANNEL) return { ok: false, error: 'SLACK_HR_CHANNEL not set' }

  try {
    const res = await fetch('https://slack.com/api/chat.postMessage', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${TOKEN}`,
        'Content-Type': 'application/json; charset=utf-8',
      },
      body: JSON.stringify({
        channel: CHANNEL,
        text,
        ...(threadTs ? { thread_ts: threadTs } : {}),
        /* Tagging only works when Slack is allowed to parse the <@U…>
           syntax, which it is by default — but unfurling link previews in
           an operational channel is noise. */
        unfurl_links: false,
        unfurl_media: false,
      }),
    })
    const d = await res.json()
    if (!d.ok) return { ok: false, error: d.error }
    return { ok: true, ts: d.ts }
  } catch (err) {
    return { ok: false, error: (err as Error).message }
  }
}
