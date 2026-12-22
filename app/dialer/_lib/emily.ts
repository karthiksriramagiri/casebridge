import type { RepState } from './floor-watch'

/* Emily's voice: direct, not warm.

   She states what she measured and what she expects. No softeners, no
   apology for asking. The reason is not bluntness for its own sake — a
   message that opens with "everything alright?" invites a conversation,
   and this is not one. It is a prompt to get back on the dialer.

   What she must keep is the SIGNAL. "You're slow" can only be resented;
   "no calls for 14 min, clocked in, nothing in GHL" can be checked, and
   corrected when she is wrong — which she sometimes is, because GHL does
   not report a call that is still running. Naming the evidence is what
   keeps a blunt message fair. */

const CHANNEL = (process.env.SLACK_HR_CHANNEL ?? '').trim()
const TOKEN   = (process.env.SLACK_HR_BOT_TOKEN ?? '').trim()

export function nudgeText(rep: RepState): string {
  const who = rep.slackUserId ? `<@${rep.slackUserId}>` : rep.name
  const mins = rep.idleMs === null ? null : Math.floor(rep.idleMs / 60000)

  const quiet = mins === null
    ? "I haven't seen any calls from you yet today"
    : `I haven't seen a call from you in ${mins} min`

  /* What GHL says, in the rep's favour wherever possible.

     Stated as an observation about what SHE can see, never as a verdict
     on what they were doing. GHL does not report a call that is still
     running, so "you're not on GHL either" is a claim she cannot actually
     support — "it doesn't look like you're on a GHL call" is the same
     information without asserting something that is wrong often enough
     to matter. When there is a recent call to name, naming it shows the
     working and makes the message arguable rather than accusatory. */
  const ghl = rep.lastGhlCallEndedAt
    ? ` Your last GHL call ended ${Math.floor((Date.now() - rep.lastGhlCallEndedAt) / 60000)} min ago, so it doesn't look like you're on one now.`
    : " It doesn't look like you're on a GHL call either."

  /* Question first, instruction second. The order matters: asking after
     telling reads as rhetorical, and a rep who was genuinely busy has
     nowhere to put the answer. The instruction itself is not softened —
     the question is there to catch the case where she is wrong, not to
     make the expectation negotiable. */
  return `${who} ${quiet} and you're clocked in.${ghl} What are you working on at the moment? Please get back on the dialer now.`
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
