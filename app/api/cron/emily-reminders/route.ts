import { NextRequest, NextResponse } from 'next/server'
import { createClient } from '@supabase/supabase-js'
import { postAsEmily } from '@/app/dialer/_lib/emily'

/* Firing the reminders that have come due.

   No model call. The time was worked out once, when the rep asked; this
   job only compares it to now. Anything overdue fires — a reminder that
   missed its minute because the cron was late is still wanted, where one
   silently dropped is worse than one arriving three minutes late. */

function db() {
  return createClient(process.env.NEXT_PUBLIC_SUPABASE_URL!, process.env.SUPABASE_SERVICE_ROLE_KEY!)
}

export const dynamic = 'force-dynamic'

export async function GET(req: NextRequest) {
  const auth   = req.headers.get('authorization')
  const secret = req.nextUrl.searchParams.get('secret')
  if (auth !== `Bearer ${process.env.CRON_SECRET}` && secret !== process.env.CRON_SECRET) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  }

  const sb = db()
  const { data: due, error } = await sb.from('dialer_reminders')
    .select('*')
    .eq('status', 'pending')
    .lte('due_at', new Date().toISOString())
    .order('due_at')
    .limit(50)

  if (error) {
    if (/does not exist|schema cache/i.test(error.message)) {
      return NextResponse.json({ ok: true, setupNeeded: true })
    }
    return NextResponse.json({ error: error.message }, { status: 500 })
  }

  let sent = 0
  for (const r of due ?? []) {
    /* Threaded onto the message where it was asked for, when there is one
       — the rep gets it back in the conversation they started rather than
       as a loose message with no context. */
    const res = await postAsEmily(`<@${r.slack_user_id}> Reminder: ${r.task}`, r.thread_ts ?? undefined)
    if (!res.ok) { console.error('[emily:reminders]', r.id, res.error); continue }
    await sb.from('dialer_reminders')
      .update({ status: 'sent', sent_at: new Date().toISOString() }).eq('id', r.id)
    sent++
  }

  return NextResponse.json({ ok: true, due: (due ?? []).length, sent })
}
