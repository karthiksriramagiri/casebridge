import { NextRequest, NextResponse } from 'next/server'
import crypto from 'crypto'
import type Anthropic from '@anthropic-ai/sdk'
import { anthropic } from '@/app/venu/_lib/anthropic'
import { createClient } from '@supabase/supabase-js'
import { TOOL_DEFS, runTool } from '@/app/dialer/_lib/emily-tools'
import { postAsEmily } from '@/app/dialer/_lib/emily'

/* Emily, listening.

   Her own endpoint and her own signing secret, separate from the KOY Bot
   events route. That route's signature check is commented out; this one
   verifies from the first line, because Emily can read channel history
   and post under a named identity, and an unauthenticated endpoint that
   can do both is a different proposition entirely.

   She answers in two situations: tagged anywhere she has been invited, or
   a plain reply inside a thread she is already part of. The second is
   what makes a thread feel like a conversation rather than a series of
   summonses. */

const SIGNING_SECRET = (process.env.SLACK_HR_SIGNING_SECRET ?? '').trim()
const BOT_TOKEN      = (process.env.SLACK_HR_BOT_TOKEN ?? '').trim()
const MODEL          = 'claude-haiku-4-5'

export const dynamic = 'force-dynamic'
export const maxDuration = 60

function db() {
  return createClient(process.env.NEXT_PUBLIC_SUPABASE_URL!, process.env.SUPABASE_SERVICE_ROLE_KEY!)
}

/* Slack's v0 scheme, with a timing-safe compare and a replay window. */
function verify(raw: string, ts: string, sig: string): boolean {
  if (!SIGNING_SECRET || !ts || !sig) return false
  if (Math.abs(Date.now() / 1000 - Number(ts)) > 300) return false
  const mine = 'v0=' + crypto.createHmac('sha256', SIGNING_SECRET).update(`v0:${ts}:${raw}`).digest('hex')
  const a = Buffer.from(mine), b = Buffer.from(sig)
  return a.length === b.length && crypto.timingSafeEqual(a, b)
}

const SYSTEM = `You are Emily, a bot from HR at CaseBridge. You watch the sales floor's dialer.

Tone: warm but brief. Two or three sentences at most. No bullet lists unless asked for several numbers. Never apologise for checking on someone.

You are talking to sales reps and their managers in Slack. Answer from the tools — never guess a number. If a tool returns nothing useful, say so plainly rather than filling the gap.

When someone asks to be reminded, work the time out yourself into an absolute timestamp and call create_reminder. Confirm the time back to them in plain words so a misread is caught immediately.

You cannot see a GHL call that is still in progress — only ones that have ended. If someone says they were on a call, believe them and say you'll note it.`

async function replyInThread(channel: string, threadTs: string, text: string) {
  await fetch('https://slack.com/api/chat.postMessage', {
    method: 'POST',
    headers: { Authorization: `Bearer ${BOT_TOKEN}`, 'Content-Type': 'application/json; charset=utf-8' },
    body: JSON.stringify({ channel, thread_ts: threadTs, text, unfurl_links: false, unfurl_media: false }),
  }).catch(err => console.error('[emily:reply]', err))
}

async function answer(text: string, ctx: { slackUserId: string; channelId: string; threadTs: string }) {
  if (!process.env.ANTHROPIC_API_KEY) {
    await replyInThread(ctx.channelId, ctx.threadTs, "I can't reach my brain right now — no API key configured.")
    return
  }
  /* The shared helper, not a bare client. The key here is org-level and
     must name a workspace on every request or the API 400s — building a
     client without it is the third place in this codebase that would have
     had to learn that separately. */
  const client = anthropic()
  const messages: Anthropic.MessageParam[] = [{ role: 'user', content: text }]

  try {
    /* A short manual loop rather than the tool runner: at most a couple of
       lookups per question, and Slack expects the HTTP 200 inside three
       seconds — which is why the caller has already returned by now and
       this runs detached. */
    for (let turn = 0; turn < 4; turn++) {
      const res = await client.messages.create({
        model: MODEL,
        max_tokens: 1024,
        system: SYSTEM,
        tools: TOOL_DEFS as any,
        messages,
      })

      const toolUses = res.content.filter(b => b.type === 'tool_use') as Anthropic.ToolUseBlock[]
      if (!toolUses.length) {
        const out = res.content.filter(b => b.type === 'text').map(b => (b as any).text).join('').trim()
        await replyInThread(ctx.channelId, ctx.threadTs, out || 'Not sure how to answer that one.')
        return
      }

      messages.push({ role: 'assistant', content: res.content })
      const results = await Promise.all(toolUses.map(async u => ({
        type: 'tool_result' as const,
        tool_use_id: u.id,
        content: await runTool(u.name, u.input, ctx),
      })))
      messages.push({ role: 'user', content: results })
    }
    await replyInThread(ctx.channelId, ctx.threadTs, 'That took more digging than I can do here — ask me something narrower?')
  } catch (err: any) {
    console.error('[emily:answer]', err?.message ?? err)
    await replyInThread(ctx.channelId, ctx.threadTs,
      err?.status === 400 && /credit/i.test(err?.message ?? '')
        ? "I'm out of API credit — someone needs to top up the Anthropic account."
        : "Something went wrong looking that up.")
  }
}

export async function POST(req: NextRequest) {
  const raw = await req.text()

  let payload: any
  try { payload = JSON.parse(raw) } catch { return NextResponse.json({ error: 'Bad JSON' }, { status: 400 }) }

  /* The challenge is answered before verification: Slack sends it to
     establish the URL and it carries nothing sensitive. */
  if (payload.type === 'url_verification') {
    return NextResponse.json({ challenge: payload.challenge })
  }

  if (!verify(raw, req.headers.get('x-slack-request-timestamp') ?? '', req.headers.get('x-slack-signature') ?? '')) {
    return NextResponse.json({ error: 'Invalid signature' }, { status: 401 })
  }

  const e = payload.event
  if (!e) return NextResponse.json({ ok: true })

  /* Never answer herself, or any other bot. Without this one nudge
     becomes an argument between two apps. */
  if (e.bot_id || e.subtype === 'bot_message') return NextResponse.json({ ok: true })

  /* Tagged, or nothing.

     She used to answer any reply inside a thread she was part of, which
     read well in theory and was unusable in practice: a nudge drew eight
     replies between two people and she answered "ignore @JP", "Thats
     wrong", "i kno" and "Oh ok lol" in turn, as though each were
     addressed to her. A thread about a rep is not a conversation with
     the bot.

     So she speaks only when named. The cost is that following up takes a
     second @Emily — which is the correct trade: being summoned is cheap,
     being interrupted is not. */
  if (e.type !== 'app_mention') {
    /* A plain reply on one of her nudges is still worth recording, even
       though she stays quiet — whether reps answer is how the nudges are
       judged for accuracy. */
    if (e.type === 'message' && e.thread_ts && e.thread_ts !== e.ts) {
      await db().from('dialer_floor_nudges')
        .update({ replied_at: new Date().toISOString() })
        .eq('slack_ts', e.thread_ts)
        .is('replied_at', null)
    }
    return NextResponse.json({ ok: true })
  }

  const text = String(e.text ?? '').replace(/<@[A-Z0-9]+>/g, '').trim()
  if (!text) return NextResponse.json({ ok: true })

  /* Detached. Slack retries anything that does not answer within three
     seconds, and a retried event would run the whole thing twice. */
  answer(text, {
    slackUserId: e.user,
    channelId:   e.channel,
    threadTs:    e.thread_ts ?? e.ts,
  }).catch(err => console.error('[emily:detached]', err))

  return NextResponse.json({ ok: true })
}
