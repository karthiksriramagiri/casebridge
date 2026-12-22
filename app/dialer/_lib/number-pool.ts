import twilio from 'twilio'
import { createClient } from '@supabase/supabase-js'
import { extractAreaCode, AREA_CODE_STATE } from './area-codes'

// ── Types ──────────────────────────────────────────────────────────────────
export interface PoolNumber {
  phoneNumber: string   // E.164: +1XXXXXXXXXX
  areaCode:    string   // 3-digit area code
  state:       string | null  // 2-letter US state abbreviation
  firm:        string | null  // firm slug from dialer_number_firms
  pool:        string | null  // reserved pool from dialer_number_pools, if any
}

/* Numbers reserved to the Today's Leads tab.

   Dedication runs both ways, which is the whole point of it: the tab dials
   only from these, and general rotation never touches them. Mixing the two
   would blend a brand-new lead's first dial in with the main queue's
   twenty-first attempt on a three-week-old one, and neither number's
   answer rate would mean anything afterwards. */
export const TODAYS_LEADS_POOL = 'todays-leads'

// ── In-memory cache (15-min TTL) ───────────────────────────────────────────
let cachedPool: PoolNumber[] = []
let cacheExpiry = 0
const CACHE_TTL_MS = 15 * 60 * 1000

export async function getNumberPool(): Promise<PoolNumber[]> {
  if (Date.now() < cacheExpiry && cachedPool.length > 0) return cachedPool

  try {
    const client = twilio(
      process.env.TWILIO_ACCOUNT_SID!,
      process.env.TWILIO_AUTH_TOKEN!,
    )
    const [numbers, firmMap, poolMap] = await Promise.all([
      client.incomingPhoneNumbers.list({ limit: 1000 }),
      loadFirmAssignments(),
      loadPoolAssignments(),
    ])

    cachedPool = numbers
      .filter(n => n.phoneNumber.startsWith('+1'))
      .map(n => {
        const ac = extractAreaCode(n.phoneNumber)
        return {
          phoneNumber: n.phoneNumber,
          areaCode:    ac ?? '',
          state:       ac ? (AREA_CODE_STATE[ac] ?? null) : null,
          firm:        firmMap[n.phoneNumber] ?? null,
          pool:        poolMap[n.phoneNumber] ?? null,
        }
      })
      .filter(n => n.areaCode !== '')

    cacheExpiry = Date.now() + CACHE_TTL_MS
    console.log(`[number-pool] cached ${cachedPool.length} numbers ` +
      `(${Object.keys(firmMap).length} firm-assigned, ${Object.keys(poolMap).length} pool-reserved)`)
  } catch (err) {
    console.error('[number-pool] failed to fetch from Twilio', err)
    // Return stale cache if available, empty otherwise
  }

  return cachedPool
}

// Load firm assignments from Supabase
async function loadFirmAssignments(): Promise<Record<string, string>> {
  try {
    const db = createClient(
      process.env.NEXT_PUBLIC_SUPABASE_URL!,
      process.env.SUPABASE_SERVICE_ROLE_KEY!,
    )
    const { data } = await db.from('dialer_number_firms').select('phone_number, firm')
    const map: Record<string, string> = {}
    for (const row of (data || [])) {
      map[row.phone_number] = row.firm
    }
    return map
  } catch {
    return {}
  }
}

/* Pool reservations. Missing table is not an error: until the migration is
   run nothing is reserved, which is exactly the behaviour that existed
   before this feature. */
async function loadPoolAssignments(): Promise<Record<string, string>> {
  try {
    const db = createClient(
      process.env.NEXT_PUBLIC_SUPABASE_URL!,
      process.env.SUPABASE_SERVICE_ROLE_KEY!,
    )
    const { data, error } = await db.from('dialer_number_pools').select('phone_number, pool')
    if (error) {
      console.warn('[number-pool] dialer_number_pools unavailable (%s) — no numbers reserved', error.code)
      return {}
    }
    const map: Record<string, string> = {}
    for (const row of (data || [])) map[row.phone_number] = row.pool
    return map
  } catch {
    return {}
  }
}

/** How many numbers are reserved to a pool. Lets a caller warn before dialling. */
export function poolSize(pool: PoolNumber[], name: string): number {
  return pool.filter(n => n.pool === name).length
}

// ── Caller ID selection (pure function) ────────────────────────────────────
export function selectCallerId(
  leadPhone: string,
  lastDisposition: string | null,
  assignedCallerId: string | null,
  pool: PoolNumber[],
  firm?: string | null,
  opts?: { numberPool?: string | null },
): string {
  const fallback = process.env.TWILIO_CALLER_ID || '+12137344168'
  const reserved = opts?.numberPool ?? null

  /* A reserved pool overrides everything below it, including the lead's
     persistent number. The persistent number comes from the main rotation,
     so honouring it here would put a main-queue number on a Today's Leads
     dial and quietly undo the separation this exists for. Area-code and
     state preference still apply, just within the reserved set. */
  if (reserved) {
    const mine = pool.filter(n => n.pool === reserved)
    if (mine.length === 0) {
      console.warn('[number-pool] no numbers reserved to %s — using fallback caller ID', reserved)
      return fallback
    }
    return bestMatch(leadPhone, mine)
  }

  // Rule 1: Reuse the persistent number if one is assigned (set on answer or NR)
  if (assignedCallerId) {
    return assignedCallerId
  }

  /* General rotation never uses a reserved number. */
  pool = pool.filter(n => !n.pool)

  // Firm-scoped pool: only use numbers assigned to this firm
  // If no numbers are assigned to the firm, fall back to unassigned numbers
  let firmPool = pool
  if (firm) {
    const assigned = pool.filter(n => n.firm === firm)
    if (assigned.length > 0) {
      firmPool = assigned
    } else {
      // Fall back to numbers with no firm assignment (shared pool)
      firmPool = pool.filter(n => !n.firm)
      if (firmPool.length === 0) firmPool = pool
    }
  }

  // Hard state constraint: Fears → TX only, LHP → CA only
  const FIRM_STATE: Record<string, string> = { fears: 'TX', lhp: 'CA', jm: 'CA' }
  if (firm && FIRM_STATE[firm]) {
    const stateFiltered = firmPool.filter(n => n.state === FIRM_STATE[firm])
    if (stateFiltered.length > 0) firmPool = stateFiltered
  }

  if (firmPool.length === 0) return fallback

  const leadAC = extractAreaCode(leadPhone)
  if (!leadAC) {
    return firmPool[Math.floor(Math.random() * firmPool.length)].phoneNumber
  }

  // Rule 2: Exact area code match within firm pool
  const exactMatches = firmPool.filter(n => n.areaCode === leadAC)
  if (exactMatches.length > 0) {
    return exactMatches[Math.floor(Math.random() * exactMatches.length)].phoneNumber
  }

  // Rule 3: Same-state fallback within firm pool
  const leadState = AREA_CODE_STATE[leadAC] ?? null
  if (leadState) {
    const stateMatches = firmPool.filter(n => n.state === leadState)
    if (stateMatches.length > 0) {
      return stateMatches[Math.floor(Math.random() * stateMatches.length)].phoneNumber
    }
  }

  // Rule 4: Random from firm pool
  return firmPool[Math.floor(Math.random() * firmPool.length)].phoneNumber
}

/* Closest number to the lead: same area code, else same state, else any.
   Extracted so the reserved-pool branch gets the same locality preference
   the firm branch has always had. */
function bestMatch(leadPhone: string, candidates: PoolNumber[]): string {
  const pick = (xs: PoolNumber[]) => xs[Math.floor(Math.random() * xs.length)].phoneNumber
  const ac = extractAreaCode(leadPhone)
  if (!ac) return pick(candidates)

  const exact = candidates.filter(n => n.areaCode === ac)
  if (exact.length > 0) return pick(exact)

  const state = AREA_CODE_STATE[ac] ?? null
  if (state) {
    const sameState = candidates.filter(n => n.state === state)
    if (sameState.length > 0) return pick(sameState)
  }
  return pick(candidates)
}

// ── Assign a random persistent number for NR leads ─────────────────────────
export function assignRandomCallerId(pool: PoolNumber[]): string | null {
  /* Reserved numbers are excluded here too — this feeds the burst dialler,
     which is part of the general rotation. */
  const general = pool.filter(n => !n.pool)
  if (general.length === 0) return null
  return general[Math.floor(Math.random() * general.length)].phoneNumber
}
