/* Talking to Meta inside a request that has to answer.

   Every Meta-backed route here used the same shape: an AbortController with
   a fixed 25-second timeout, one per call. That bounds a single call and
   nothing else, which is the bug it looks like a fix for. A paginated read
   runs its pages in sequence, so twelve pages at a 25-second cap is a
   five-minute request — and the route had no maxDuration, so the platform
   killed it long before it could answer. From the browser that is a page
   that spins and then dies with whatever the aborted fetch said, which in
   undici is the words "This operation was aborted".

   So the timeout belongs to the request, not the call. A budget is started
   once, every call draws from it, and pagination stops when it runs low and
   says what it has. The route always answers — with less data when Meta is
   slow, never with a dead connection.

   The second thing this adds is a retry. A Meta call that times out or 500s
   is usually transient, and one of them should not empty a page. */

export interface MetaBudget {
  /** Milliseconds left before the route must answer. Never negative. */
  remaining(): number
  /** True once there is too little left to be worth another call. */
  expired(): boolean
  /** Milliseconds spent so far — for the diagnostics a slow day needs. */
  spent(): number
}

/** The least time worth starting a call with. Below this, a call can only
    land after the budget is gone, so it is not made. */
const MIN_CALL_MS = 1_500

export function startBudget(totalMs: number): MetaBudget {
  const started = Date.now()
  const left = () => Math.max(0, totalMs - (Date.now() - started))
  return {
    remaining: left,
    expired: () => left() < MIN_CALL_MS,
    spent: () => Date.now() - started,
  }
}

export interface MetaResult {
  data: any[]
  error: string | null
  paging?: { next?: string | null }
  [k: string]: any
}

/* What a failure should say.

   "This operation was aborted" is undici describing its own plumbing, and
   it reached users unedited. These say which side was slow and whether
   waiting would have helped, because that is the difference between "try
   again" and "something is broken". */
function readableError(err: unknown): string {
  const msg = (err as Error)?.message ?? String(err)
  if (/abort/i.test(msg)) return 'Meta did not answer in time'
  if (/fetch failed|ECONN|ENOTFOUND|socket/i.test(msg)) return 'Could not reach Meta'
  return msg
}

/** Worth trying again: a timeout, a connection drop, or Meta's own 5xx. */
function isTransient(status: number | null, message: string | null): boolean {
  if (status !== null && status >= 500) return true
  if (status === 429) return true
  return !!message && /did not answer in time|Could not reach Meta/.test(message)
}

/* Meta puts the reason in the body, not the status.

   A throttle arrives as a 403 (code 4, "Application request limit reached")
   or a 400 (code 2, "Service temporarily unavailable"), so a status-only
   check reads both as permanent and the caller reports "did not answer" —
   which is how a rate limit came to be described to users as a timeout, with
   a Refresh button that makes it worse.

   Quota codes are reported rather than retried: another call inside the same
   request spends quota that is already gone. Code 2 is Meta's own
   intermittent error and is worth exactly one more attempt. */
const RATE_LIMIT_CODES = new Set([4, 17, 32, 613])

function metaError(json: any, status: number): { message: string; retryable: boolean } {
  const e = json?.error
  const code = typeof e?.code === 'number' ? e.code : null
  const rateLimited = code !== null && RATE_LIMIT_CODES.has(code)

  if (rateLimited) {
    return { message: 'Meta is rate-limiting this app — too many API requests', retryable: false }
  }
  if (code === 2) {
    return { message: 'Meta is temporarily unavailable', retryable: true }
  }
  return {
    message: e?.message || `Meta returned HTTP ${status}`,
    retryable: e?.is_transient === true || isTransient(status, null),
  }
}

export interface MetaFetchOptions {
  budget: MetaBudget
  /** Cap for one attempt. The budget still wins when it is lower. */
  perCallMs?: number
  /** Extra attempts after the first, for transient failures only. */
  retries?: number
  /** Seconds of Next cache. 0 disables. */
  revalidate?: number
  /** Names the call in logs — "insights", "adsets". */
  label?: string
}

export async function metaFetch(
  url: string,
  { budget, perCallMs = 15_000, retries = 1, revalidate = 300, label = 'meta' }: MetaFetchOptions,
): Promise<MetaResult> {
  let lastError = 'Meta did not answer in time'

  for (let attempt = 0; attempt <= retries; attempt++) {
    if (budget.expired()) {
      /* Out of time before the call was made. Reported as its own thing:
         the page is short because the request ran out of room, which is a
         different problem from Meta refusing, and is fixed differently. */
      return { data: [], error: attempt === 0 ? 'Ran out of time before Meta answered' : lastError }
    }

    const ctrl = new AbortController()
    /* Whichever is sooner. A per-call cap keeps one stuck call from eating
       the whole budget; the budget keeps the sum of them inside the request. */
    const timeout = Math.min(perCallMs, budget.remaining())
    const timer = setTimeout(() => ctrl.abort(), timeout)
    try {
      const res = await fetch(url, {
        signal: ctrl.signal,
        ...(revalidate > 0 ? { next: { revalidate } } : { cache: 'no-store' as const }),
      })
      const json = await res.json().catch(() => null)
      if (!res.ok || json?.error) {
        const { message, retryable } = metaError(json, res.status)
        if (retryable && attempt < retries && !budget.expired()) {
          lastError = message
          console.warn(`[meta:${label}] ${message} — retrying`)
          /* A beat before trying again. Meta's intermittent error clears on
             its own and an instant retry usually lands inside the same
             blip; the budget still caps how long this can cost. */
          await new Promise(r => setTimeout(r, Math.min(1_000, budget.remaining())))
          continue
        }
        console.error(`[meta:${label}] ${message}`)
        return { data: [], error: message }
      }
      return json as MetaResult
    } catch (err) {
      const message = readableError(err)
      lastError = message
      if (isTransient(null, message) && attempt < retries && !budget.expired()) {
        console.warn(`[meta:${label}] ${message} after ${timeout}ms — retrying`)
        continue
      }
      console.error(`[meta:${label}] ${message}`)
      return { data: [], error: message }
    } finally {
      clearTimeout(timer)
    }
  }

  return { data: [], error: lastError }
}

export interface MetaPagedResult {
  data: any[]
  error: string | null
  /** True when there were more pages than the budget or the cap allowed. */
  truncated: boolean
}

/** Follows paging.next until the pages, or the budget, run out. */
export async function metaFetchAll(
  firstUrl: string,
  opts: MetaFetchOptions & { maxPages?: number },
): Promise<MetaPagedResult> {
  const { maxPages = 12, ...rest } = opts
  const out: any[] = []
  let next: string | null = firstUrl
  let pages = 0
  let error: string | null = null

  while (next && pages < maxPages) {
    /* Checked before each page rather than only inside the call: stopping
       with nine pages of a twelve-page read is a short answer, and a short
       answer in time beats a complete one the platform kills. */
    if (opts.budget.expired()) break
    const json: MetaResult = await metaFetch(next, rest)
    if (json.error) {
      /* Pages already collected are kept. A sweep that fails on page four
         still knows about the first three, and throwing them away is how a
         transient blip turned into an empty page. */
      error = out.length > 0 ? null : json.error
      if (out.length === 0) return { data: [], error, truncated: false }
      break
    }
    out.push(...(json.data || []))
    next = json.paging?.next ?? null
    pages++
  }

  return { data: out, error, truncated: !!next }
}
