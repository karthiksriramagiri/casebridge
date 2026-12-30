import { NextRequest, NextResponse } from 'next/server'
import { createClient } from '@supabase/supabase-js'
import crypto from 'crypto'

const admin = createClient(
  process.env.NEXT_PUBLIC_SUPABASE_URL!,
  process.env.SUPABASE_SERVICE_ROLE_KEY!
)

const SLACK_SIGNING_SECRET = process.env.SLACK_SIGNING_SECRET || ''
const SLACK_BOT_TOKEN = process.env.SLACK_BOT_TOKEN || ''
const SLACK_NR_LEAD_CHANNELS = new Set(
  (process.env.SLACK_NR_LEADS_CHANNELS || '').split(',').map(s => s.trim()).filter(Boolean)
)
const SLACK_NEW_LEAD_CHANNELS = new Set(
  (process.env.SLACK_NEW_LEAD_CHANNELS || '').split(',').map(s => s.trim()).filter(Boolean)
)

// This channel isn't about "leads" specifically, so the claim reply reads as
// a plain claim rather than "got the lead!" everywhere else uses.
const SMS_CLAIM_CHANNEL = 'C0ANF09H6NQ'

// Returns true if the message is a root channel message (not a thread reply).
// conversations.history only surfaces root messages, so if the exact ts isn't
// found there, the reacted message must be a thread reply.
async function isRootMessage(channel: string, ts: string): Promise<boolean> {
  if (!SLACK_BOT_TOKEN) return true
  try {
    const res = await fetch(
      `https://slack.com/api/conversations.history?channel=${channel}&latest=${ts}&limit=1&inclusive=true`,
      { headers: { Authorization: `Bearer ${SLACK_BOT_TOKEN}` } }
    )
    const d = await res.json()
    const msg = d.messages?.[0]
    // Must be the exact message AND either have no thread_ts or thread_ts === its own ts
    return !!msg && msg.ts === ts && (!msg.thread_ts || msg.thread_ts === msg.ts)
  } catch {
    return true // if check fails, allow through
  }
}

async function postThreadReply(channel: string, threadTs: string, text: string) {
  if (!SLACK_BOT_TOKEN) { console.log('[lead-claim] no bot token'); return null }
  const res = await fetch('https://slack.com/api/chat.postMessage', {
    method: 'POST',
    headers: { Authorization: `Bearer ${SLACK_BOT_TOKEN}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ channel, thread_ts: threadTs, text }),
  })
  const json = await res.json()
  console.log('[lead-claim] chat.postMessage:', JSON.stringify(json))
  return json
}

// Verify the request came from Slack
function verifySlackSignature(body: string, timestamp: string, signature: string): boolean {
  if (!SLACK_SIGNING_SECRET) return true // skip in dev
  const age = Math.abs(Date.now() / 1000 - Number(timestamp))
  if (age > 300) return false // reject requests older than 5 min
  const baseString = `v0:${timestamp}:${body}`
  const expected = 'v0=' + crypto.createHmac('sha256', SLACK_SIGNING_SECRET).update(baseString).digest('hex')
  return crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(signature))
}

export async function POST(req: NextRequest) {
  const rawBody = await req.text()

  // Handle URL verification before signature check (challenge is not sensitive)
  let payload: any
  try { payload = JSON.parse(rawBody) } catch { return NextResponse.json({ error: 'Bad JSON' }, { status: 400 }) }
  if (payload.type === 'url_verification') {
    return NextResponse.json({ challenge: payload.challenge })
  }

  const timestamp = req.headers.get('x-slack-request-timestamp') || ''
  const signature = req.headers.get('x-slack-signature') || ''

  // TODO: re-enable after confirming events flow
  // if (!verifySlackSignature(rawBody, timestamp, signature)) {
  //   return NextResponse.json({ error: 'Invalid signature' }, { status: 401 })
  // }

  console.log('[slack/events] payload type:', payload.type, 'event type:', payload.event?.type, 'channel:', payload.event?.item?.channel)

  const event = payload.event
  if (!event) return NextResponse.json({ ok: true })

  // Capture Lead Bot messages as new lead sightings
  if (event.type === 'message' && !event.subtype && event.bot_profile) {
    const botName = (event.bot_profile?.name || event.username || '').toLowerCase()
    if (botName.includes('lead') && event.channel && event.ts) {
      const channel = event.channel
      if (SLACK_NR_LEAD_CHANNELS.size === 0 || SLACK_NR_LEAD_CHANNELS.has(channel)) {
        const postedAt = new Date(parseFloat(event.ts) * 1000).toISOString()
        // Extract contact name from message text if possible
        const nameMatch = (event.text || '').match(/Name\s*:\s*([^\n]+)/i)
        const contactName = nameMatch ? nameMatch[1].trim() : null
        await admin.from('nr_lead_sightings').upsert(
          {
            contact_id:     event.ts, // Slack message ts as unique ID
            contact_name:   contactName,
            first_seen_at:  postedAt,
            opp_created_at: postedAt,
          },
          { onConflict: 'contact_id', ignoreDuplicates: true }
        )
      }
    }
    return NextResponse.json({ ok: true })
  }

  if (event.type === 'reaction_added') {
    const channel = event.item?.channel
    const messageTsStr: string = event.item?.ts || ''
    const eventTsStr: string   = event.event_ts || ''
    const slackUserId: string  = event.user || ''

    // Temporary: console logs are getting lost in this deployment's log volume,
    // so write unconditionally to a durable table to confirm what Slack actually sent.
    await admin.from('lead_claims').insert({
      message_ts: `debug:${Date.now()}`,
      channel_id: channel ?? null,
      claimed_by_slack_id: `debug:reaction=${event.reaction}:ts=${messageTsStr || 'MISSING'}:ets=${eventTsStr || 'MISSING'}:user=${slackUserId || 'MISSING'}`,
    }).then(
      (r) => console.log('[debug-insert] ok', r.error?.message),
      (e) => console.log('[debug-insert] threw', e?.message),
    )

    if (!messageTsStr || !eventTsStr || !slackUserId || !channel) {
      console.log('[reaction_added] missing a required field, returning early')
      return NextResponse.json({ ok: true })
    }

    try {

    const messagePostedAt = new Date(parseFloat(messageTsStr) * 1000)
    const reactedAt       = new Date(parseFloat(eventTsStr) * 1000)
    const responseSeconds = Math.round((reactedAt.getTime() - messagePostedAt.getTime()) / 1000)

    // ── Response time tracking (NR lead channels) ─────────────────────────────
    if (SLACK_NR_LEAD_CHANNELS.size === 0 || SLACK_NR_LEAD_CHANNELS.has(channel)) {
      const { data: profile } = await admin
        .from('profiles')
        .select('id, name')
        .eq('slack_user_id', slackUserId)
        .maybeSingle()

      await admin.from('lead_response_events').insert({
        contact_id:         messageTsStr,
        worker_id:          profile?.id || null,
        worker_name:        profile?.name || slackUserId,
        event_type:         'slack_reaction',
        lead_first_seen_at: messagePostedAt.toISOString(),
        responded_at:       reactedAt.toISOString(),
        response_seconds:   responseSeconds,
      })
    }

    // ── Lead claim winner announcement (new lead channels, ✅ only) ───────────
    if (
      event.reaction === 'white_check_mark' &&
      (SLACK_NEW_LEAD_CHANNELS.size === 0 || SLACK_NEW_LEAD_CHANNELS.has(channel))
    ) {
      // Only fire for reactions on the root lead message, not thread replies
      const isRoot = await isRootMessage(channel, messageTsStr)
      if (!isRoot) {
        console.log('[lead-claim] reaction on thread reply, skipping')
        return NextResponse.json({ ok: true })
      }

      console.log('[lead-claim] ✅ reaction in channel', channel, 'by', slackUserId, 'has bot token:', !!SLACK_BOT_TOKEN)

      const { data: profile } = await admin
        .from('profiles')
        .select('id, name')
        .eq('slack_user_id', slackUserId)
        .maybeSingle()

      const { error: claimError } = await admin
        .from('lead_claims')
        .insert({ message_ts: messageTsStr, channel_id: channel, claimed_by_slack_id: slackUserId })

      console.log('[lead-claim] insert result — error:', claimError?.code, claimError?.message)

      const isSmsChannel = channel === SMS_CLAIM_CHANNEL

      if (!claimError) {
        const displayName = profile?.name || `<@${slackUserId}>`
        console.log('[lead-claim] winner:', displayName, '— posting to thread')
        const text = isSmsChannel ? `✅ *${displayName}* claimed this!` : `✅ *${displayName}* got the lead!`
        const res = await postThreadReply(channel, messageTsStr, text)
        console.log('[lead-claim] postMessage result:', res)
      } else if (claimError.code === '23505') {
        const { data: existing } = await admin
          .from('lead_claims')
          .select('claimed_by_slack_id')
          .eq('message_ts', messageTsStr)
          .single()
        if (existing) {
          const { data: firstProfile } = await admin
            .from('profiles')
            .select('name')
            .eq('slack_user_id', existing.claimed_by_slack_id)
            .maybeSingle()
          const firstName = firstProfile?.name || `<@${existing.claimed_by_slack_id}>`
          const text = isSmsChannel
            ? `⚡ *${firstName}* already claimed this.`
            : `⚡ *${firstName}* already claimed this lead first.`
          await postThreadReply(channel, messageTsStr, text)
        }
      }
    }

    } catch (err) {
      console.error('[reaction_added] error:', err)
      try {
        await admin.from('lead_claims').insert({
          message_ts: `debug:${Date.now()}`,
          channel_id: channel ?? null,
          claimed_by_slack_id: `debug:threw:${(err as Error)?.message ?? String(err)}`.slice(0, 200),
        })
      } catch {}
    }
  }

  return NextResponse.json({ ok: true })
}
