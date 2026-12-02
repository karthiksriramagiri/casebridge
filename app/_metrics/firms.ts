/* ═══════════════════════════════════════════════════════════════════════════
   Firm codes

   Every ad name is pipe-delimited and carries the firm it runs for:

     0817 | B0001SP_V1 | LHP_SP | BR | RIP | A2 | B2 | GA-WIN
                         ^^^^^^
     0910 | B00084_IMG2 | LHP | IMG | RIP | MSG-RearEnd
                          ^^^

   It is usually the third segment, but the position is not guaranteed across
   older naming, so every segment is checked against the known set instead.
   ═══════════════════════════════════════════════════════════════════════════ */

/* `label` is the code as the legacy center's firm tabs have always shown it.
   `name` is the firm as a person would say it, used by the Creative Center.
   Both are kept so renaming for one surface cannot silently relabel the other.

   JM_SP and FL were missing here. firmOf matches a whole pipe segment, so
   "JM_SP" never matched "JM" — it fell through to UNKNOWN_FIRM, leaving 14
   Spanish Jacoby & Meyers ads and 4 FL ads unattributed in every report that
   groups by firm. Adding them fixes that for the legacy center too. */
type Firm = {
  code: string
  label: string
  name: string
  /* Other spellings of the same firm, as they appear in ad names.

     Bernard Law is written BLG in the campaign and BL in the firm list it
     was first added under. Two entries would be two firm tabs for one
     client, each holding half the ads; one entry with the other spelling
     listed here keeps them together. The canonical code is what every
     report groups on. */
  aliases?: string[]
  /* Not being advertised for any more.

     Archived rather than deleted: ads already in the account still carry
     the code, and a firm the list does not know becomes UNKNOWN — spend
     that belongs to somebody turning into spend that belongs to nobody.
     So it keeps attributing, and only stops being offered as a choice. */
  archived?: boolean
}

export const FIRMS: Firm[] = [
  /* Larry H. Parker twice, English and Spanish, because the floor reads them
     apart: the two run different creative at different costs, and merging
     them hid which half a CPL belonged to. BY_LENGTH below is what keeps
     LHP_SP matching before LHP rather than being swallowed by it. */
  { code: 'LHP',    label: 'LHP',    name: 'Larry H. Parker' },
  { code: 'LHP_SP', label: 'LHP_SP', name: 'Larry H. Parker [SPANISH]' },
  { code: 'JM',     label: 'JM',     name: 'Jacoby & Meyers' },
  { code: 'JM_SP',  label: 'JM_SP',  name: 'Jacoby & Meyers [SPANISH]' },
  /* Bernard Law — Washington. Runs in the Accident Support Desk account
     alongside Larry H. Parker, so the campaign code is the only thing that
     separates their spend. `BL` is the same firm under its older spelling. */
  { code: 'BLG',    label: 'BLG',    name: 'Bernard Law', aliases: ['BL'] },
  /* DK Law. Its ad sets are named DKL and the firm was not in this list at
     all, so six live ads reported no firm — spend that belongs to somebody
     showing as belonging to nobody. */
  { code: 'DKL',    label: 'DKL',    name: 'DK Law' },
  // No full name supplied for these yet — they show as their code until one is.
  // Fears Law — not running. Its ads still attribute; see `archived`.
  { code: 'FL',     label: 'FL',     name: 'Fears Law', archived: true },
  { code: 'EBL',    label: 'EBL',    name: 'EBL' },
]

/** Firms still being advertised for — what a chooser should offer. */
export const ACTIVE_FIRMS = FIRMS.filter((f) => !f.archived)

/** Is this code (or any spelling of it) a firm we have stopped running? */
export function isArchivedFirm(code: string | null | undefined): boolean {
  if (!code) return false
  const want = String(code).trim().toUpperCase()
  return FIRMS.some(
    (f) => f.archived && (f.code === want || (f.aliases ?? []).some((a) => a === want)),
  )
}

/** The firm as a person would say it; falls back to the code, then to a dash. */
export function firmName(code: string | null | undefined): string {
  if (!code) return UNKNOWN_FIRM
  const want = String(code).trim().toUpperCase()
  /* Aliases answer here too. A row stamped with the older spelling has to
     read as the firm, not as the spelling — otherwise the same client
     appears twice on one screen under two different names. */
  const firm = FIRMS.find(f => f.code === want || (f.aliases ?? []).some(a => a === want))
  return firm?.name ?? code
}

/* Every spelling that identifies a firm, canonical code first.

   Longest first: "LHP_SP" must win before "LHP" can match a prefix of it,
   and "BL" must not swallow a segment that is really "EBL". Matching is on
   whole segments, so this is belt and braces — but the sort is what keeps
   it true if that ever changes. */
const BY_LENGTH = FIRMS
  .flatMap((f) => [f.code, ...(f.aliases ?? [])].map((spelling) => ({ spelling, code: f.code })))
  .sort((a, b) => b.spelling.length - a.spelling.length)

export const UNKNOWN_FIRM = '—'

/* The firm a pipe-delimited Meta name belongs to.

   Called with the AD SET name in the Creative Center. The ad set is where
   the firm is actually decided — a campaign can carry more than one firm's
   ad sets, and an ad's own name is written by whoever built it and is the
   likeliest of the three to be typed wrong. Any pipe-delimited name works;
   only the segments are read. */
export function firmOf(name: string | null | undefined): string {
  if (!name) return UNKNOWN_FIRM
  const segments = name.split('|').map(s => s.trim().toUpperCase())
  for (const f of BY_LENGTH) {
    // The canonical code, whichever spelling matched.
    if (segments.includes(f.spelling)) return f.code
  }
  return UNKNOWN_FIRM
}
