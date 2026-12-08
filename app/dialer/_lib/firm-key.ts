/* The many names one firm arrives under.

   The DocuSeal chooser sends a key ('bernard'), the passenger form sends
   whatever the queue stored for the lead ('blg'), and older callers send a
   display name ('Bernard Law'). They all mean the same firm.

   This was a ternary inside the send route that knew only Parker and Fears;
   every other firm fell through as its raw string. 'blg' is what
   dialer_attempts actually holds for Bernard Law, and it matched no
   template, so a rep sending a passenger contract on a Bernard Law lead got
   a 400 every time — surfaced as "Failed to send passenger contract — check
   console".

   Kept out of the route so it can be tested without pulling next/server in,
   and so anything else that has to turn a firm into a key reads the same
   table. */

/** Every spelling we accept, mapped to the canonical template key. */
export const FIRM_ALIASES: Record<string, string> = {
  lhp: 'lhp', 'larry h. parker': 'lhp', 'larry h parker': 'lhp',
  lhp_s: 'lhp_s', lhp_sp: 'lhp_s', 'lhp spanish': 'lhp_s',
  jm: 'jm', 'jacoby & meyers': 'jm', 'jacoby and meyers': 'jm',
  bernard: 'bernard', blg: 'bernard', bl: 'bernard', 'bernard law': 'bernard',
  dkl: 'dkl', dk: 'dkl', 'dk law': 'dkl',
  eb: 'eb', ebl: 'eb', 'ed bernstein': 'eb', 'eb agreement': 'eb',
  fears: 'fears', fl: 'fears', 'fears law': 'fears',
  cowen: 'cowen', 'cowen law': 'cowen',
}

export function resolveFirmKey(firm: string | null | undefined): string {
  const raw = String(firm ?? '').trim().toLowerCase()
  if (!raw) return ''
  if (FIRM_ALIASES[raw]) return FIRM_ALIASES[raw]
  /* Substring matching last, and only for the two whose display names vary
     most. After the exact table, so a code like 'blg' can never be read as
     something looser on its way past. */
  if (raw.includes('parker')) return 'lhp'
  if (raw.includes('fear')) return 'fears'
  return raw
}
