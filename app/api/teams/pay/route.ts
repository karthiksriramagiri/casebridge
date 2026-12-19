import { NextResponse } from 'next/server'
import { createClient } from '@/lib/supabase/server'
import { createClient as adminClient } from '@supabase/supabase-js'
import { buildPaycheck } from '@/lib/paycheck'

/* A rep's own paycheck.

   The whole calculation lives in lib/paycheck so the admin view of this
   cheque cannot drift from what the rep is shown. This route is the part
   that is specific to a rep reading their own: who they are, and the
   display name the ghl_leads `closer` column carries for them. */

const admin = adminClient(
  process.env.NEXT_PUBLIC_SUPABASE_URL!,
  process.env.SUPABASE_SERVICE_ROLE_KEY!
)

export async function GET() {
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })

  const { data: profile } = await admin.from('profiles').select('name').eq('id', user.id).single()
  const repName = (profile?.name || '').trim()

  return NextResponse.json(await buildPaycheck(admin, user.id, repName))
}
