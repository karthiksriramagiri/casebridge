import { NextRequest, NextResponse } from 'next/server'
import { alertConnected } from '@/app/dialer/_lib/call-connected-slack'

/* The call bar's "Connected" button. A webhook URL has no business living
   in the browser bundle, so this just forwards the click server-side. */
export async function POST(req: NextRequest) {
  const { repName, leadName, leadPhone, firm } = await req.json().catch(() => ({} as any))
  if (!repName) return NextResponse.json({ error: 'repName required' }, { status: 400 })

  const result = alertConnected({
    repName,
    leadName:  leadName ?? null,
    leadPhone: leadPhone ?? null,
    firm:      firm ?? null,
  })
  if (!result.sent) return NextResponse.json({ error: result.reason }, { status: 503 })
  return NextResponse.json({ ok: true })
}
