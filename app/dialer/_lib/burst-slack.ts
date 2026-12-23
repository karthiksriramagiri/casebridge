/* Telling the floor that somebody picked up and nobody was free.

   An overflow is a real person who answered a call we placed and found no
   rep on the other end. It is the one event in burst dialling that costs
   something outside the system — it is the call the TSR's abandonment cap
   counts — so it is announced rather than logged quietly.

   Its own webhook, not one of the twenty-seven already in .env.local. The
   others each belong to a channel somebody watches for a different reason,
   and quietly reusing one would put dialler alarms into a channel that was
   never asked to receive them. */

const WEBHOOK = (process.env.SLACK_DIALER_OVERFLOW_WEBHOOK ?? '').trim()

export interface OverflowAlert {
  contactName: string | null
  phone:       string | null
  firm:        string | null
  /** The rep whose burst it was. */
  dialedBy:    string
  /** Who picked it up instead, when a free seat was found. */
  routedTo:    string | null
  burstId:     string
  /** Why nobody took the call: a second human while another lane was
      already open, or the rep simply never opened this lane in time. */
  reason?:     'second_human' | 'timeout'
}

/** Fire-and-forget: a Slack outage must never hold up a live call. */
export function alertOverflow(a: OverflowAlert): void {
  if (!WEBHOOK) {
    console.warn('[burst:slack] SLACK_DIALER_OVERFLOW_WEBHOOK not set — alert dropped', a.burstId)
    return
  }

  const who  = a.contactName?.trim() || a.phone || 'Unknown lead'
  const took = a.routedTo
    ? `picked up by *${a.routedTo}*`
    : '*nobody was free — this call was abandoned*'
  const cause = a.reason === 'timeout'
    ? `answered ${a.dialedBy}'s call-all and wasn't opened in time`
    : `answered ${a.dialedBy}'s call-all at the same time as another lead`

  const text = `:telephone_receiver: ${who} ${cause} — ${took}`

  const body = {
    text,
    blocks: [
      {
        type: 'section',
        text: { type: 'mrkdwn', text },
      },
      {
        type: 'context',
        elements: [{
          type: 'mrkdwn',
          text: [
            a.firm ? `*${a.firm.toUpperCase()}*` : null,
            a.phone,
            `dialled by ${a.dialedBy}`,
            `burst \`${a.burstId.slice(0, 8)}\``,
          ].filter(Boolean).join('  ·  '),
        }],
      },
    ],
  }

  fetch(WEBHOOK, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  }).catch(err => console.error('[burst:slack]', err))
}

export interface LeadRemovedAlert {
  contactName: string | null
  phone:       string | null
  firm:        string | null
  removedBy:   string
  /** What the rep typed, if anything. */
  reason:      string | null
}

/* A rep pulled a lead out of a burst.

   Worth announcing for the same reason the overflow is: the lead stops
   being called today and nothing on any screen says who decided that or
   why. Same channel, different colour of message — these are routine,
   where an overflow is not. */
export function alertLeadRemoved(a: LeadRemovedAlert): void {
  if (!WEBHOOK) {
    console.warn('[burst:slack] SLACK_DIALER_OVERFLOW_WEBHOOK not set — removal alert dropped')
    return
  }

  const who = a.contactName?.trim() || a.phone || 'Unknown lead'
  const text = `:wastebasket: *${a.removedBy}* removed ${who} from the dialler${a.reason ? ` — ${a.reason}` : ''}`

  fetch(WEBHOOK, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      text,
      blocks: [
        { type: 'section', text: { type: 'mrkdwn', text } },
        {
          type: 'context',
          elements: [{
            type: 'mrkdwn',
            text: [
              a.firm ? `*${a.firm.toUpperCase()}*` : null,
              a.phone,
              'no further calls today',
            ].filter(Boolean).join('  ·  '),
          }],
        },
      ],
    }),
  }).catch(err => console.error('[burst:slack]', err))
}
