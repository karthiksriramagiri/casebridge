'use client'

import { useEffect, useState } from 'react'
import { createClient } from '@/lib/supabase/client'

/* Somebody is on the line right now and nobody took them.

   An overflow is the one event on this floor that is urgent to people who
   did not cause it: a real person answered a call we placed, the rep who
   dialled was already talking, and the few seconds before they hang up are
   all there is. Slack is too slow for that — this is the same alert on the
   screen the rep is already looking at.

   It listens on dialer_burst_legs rather than polling, because the window
   it matters in is about five seconds wide and a poll interval short
   enough to catch it would be a poll interval nobody should run all day.

   The rep whose burst it was is excluded: they already know, and they are
   mid-sentence with the other caller. */
export function OverflowBanner({ identity }: { identity: string }) {
  const [alert, setAlert] = useState<{ name: string; phone: string | null; firm: string | null } | null>(null)

  useEffect(() => {
    const supabase = createClient()
    const ch = supabase
      .channel('burst-overflow')
      .on('postgres_changes',
        { event: 'UPDATE', schema: 'public', table: 'dialer_burst_legs' },
        async (payload: any) => {
          const row = payload.new
          if (!row || row.outcome !== 'overflow') return

          /* Whose burst was it? The alert is for everyone else. */
          const { data: burst } = await supabase
            .from('dialer_bursts').select('rep_identity').eq('id', row.burst_id).maybeSingle()
          if (burst?.rep_identity === identity) return

          setAlert({
            name:  row.contact_name || row.phone || 'A lead',
            phone: row.phone ?? null,
            firm:  row.firm ?? null,
          })
          /* Clears itself. The call it refers to is over in seconds and a
             banner that outlives it is just noise on the next call. */
          setTimeout(() => setAlert(null), 20000)
        })
      .subscribe()

    return () => { supabase.removeChannel(ch) }
  }, [identity])

  if (!alert) return null

  return (
    <div
      role="alert"
      className="fixed top-3 left-1/2 -translate-x-1/2 z-50 max-w-lg w-[calc(100%-1.5rem)]
                 rounded-xl border border-destructive/40 bg-destructive/10 backdrop-blur
                 px-4 py-3 shadow-lg"
    >
      <div className="flex items-start gap-3">
        <span className="mt-0.5 inline-block w-2 h-2 rounded-full bg-destructive animate-pulse shrink-0" />
        <div className="min-w-0">
          <p className="text-sm font-semibold text-destructive">
            {alert.name} answered — no rep was free
          </p>
          <p className="text-xs text-destructive/80 mt-0.5">
            {[alert.phone, alert.firm?.toUpperCase()].filter(Boolean).join(' · ')}
            {' — call them back now if you are free.'}
          </p>
        </div>
        <button
          onClick={() => setAlert(null)}
          className="ml-auto text-xs text-destructive/70 hover:text-destructive shrink-0"
          aria-label="Dismiss"
        >
          ✕
        </button>
      </div>
    </div>
  )
}
