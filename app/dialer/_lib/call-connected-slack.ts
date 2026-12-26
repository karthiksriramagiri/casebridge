/* A rep flagging "I'm connected" to the floor.

   Unlike the burst overflow alert, nothing here decides this is worth
   announcing — the rep does, by pressing the button on the call bar. It
   exists for the moments an automated alert can't catch: a hot lead worth
   a second set of ears, a case someone on the floor asked to be told
   about the moment it picked up, a call the rep wants a witness to.

   Its own webhook, not one of the others already in .env.local — the same
   reason burst-slack.ts has its own: each belongs to a channel somebody
   watches for a specific reason, and reusing one quietly puts a different
   kind of alarm in front of people who never asked for it. */

const WEBHOOK = (process.env.SLACK_DIALER_CONNECTED_WEBHOOK ?? '').trim()

export interface ConnectedAlert {
  repName:   string
  leadName:  string | null
  leadPhone: string | null
  firm:      string | null
}

/** Fire-and-forget: a Slack outage must never hold up a live call. */
export function alertConnected(a: ConnectedAlert): { sent: boolean; reason?: string } {
  if (!WEBHOOK) {
    console.warn('[call:slack] SLACK_DIALER_CONNECTED_WEBHOOK not set — notification dropped')
    return { sent: false, reason: 'SLACK_DIALER_CONNECTED_WEBHOOK is not set' }
  }

  const who = a.leadName?.trim() || a.leadPhone || 'a lead'
  const text = `:large_green_circle: *${a.repName}* is connected with *${who}*`

  const body = {
    text,
    blocks: [
      { type: 'section', text: { type: 'mrkdwn', text } },
      ...(a.firm || a.leadPhone ? [{
        type: 'context',
        elements: [{
          type: 'mrkdwn',
          text: [a.firm ? `*${a.firm.toUpperCase()}*` : null, a.leadPhone].filter(Boolean).join('  ·  '),
        }],
      }] : []),
    ],
  }

  fetch(WEBHOOK, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  }).catch(err => console.error('[call:slack]', err))

  return { sent: true }
}
