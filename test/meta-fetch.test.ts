import test from 'node:test'
import assert from 'node:assert/strict'
import { metaFetch, metaFetchAll, startBudget } from '../lib/meta-fetch.ts'

/* The failure these guard against: a request that never answers.

   Each Meta call used to carry its own 25-second abort and nothing bounded
   the sum of them, so a paginated read could run for minutes and be killed
   by the platform mid-flight. The browser saw a page that spun and then
   died. Every test here is about the request answering — in time, with
   whatever it has. */

const realFetch = globalThis.fetch

function stub(handler: (url: string, init: any) => Promise<any>) {
  globalThis.fetch = handler as unknown as typeof globalThis.fetch
}
const restore = () => { globalThis.fetch = realFetch }

/** A response that never resolves until its signal aborts. */
const hangs = () => (_url: string, init: any) =>
  new Promise<any>((_resolve, reject) => {
    init.signal.addEventListener('abort', () =>
      reject(Object.assign(new Error('This operation was aborted'), { name: 'AbortError' })))
  })

const ok = (body: any) => async () => ({ ok: true, status: 200, json: async () => body })

test('a budget reports what is left and expires', () => {
  const b = startBudget(10_000)
  assert.ok(b.remaining() > 9_000)
  assert.equal(b.expired(), false)
  assert.equal(startBudget(0).expired(), true)
  // Under the floor there is no point starting a call.
  assert.equal(startBudget(500).expired(), true)
})

test('a hung call is given up on inside the budget, not after 25s', async () => {
  stub(hangs())
  try {
    const started = Date.now()
    const res = await metaFetch('https://graph.facebook.com/x', {
      budget: startBudget(2_000), retries: 0,
    })
    const took = Date.now() - started
    assert.ok(took < 2_500, `gave up after ${took}ms`)
    assert.deepEqual(res.data, [])
    // The words undici uses never reach a user.
    assert.equal(res.error, 'Meta did not answer in time')
  } finally { restore() }
})

test('a transient failure is retried once and can succeed', async () => {
  let calls = 0
  stub(async () => {
    calls++
    if (calls === 1) return { ok: false, status: 503, json: async () => ({}) }
    return { ok: true, status: 200, json: async () => ({ data: [{ id: 'a' }] }) }
  })
  try {
    const res = await metaFetch('https://graph.facebook.com/x', { budget: startBudget(10_000) })
    assert.equal(calls, 2)
    assert.equal(res.error, undefined)
    assert.deepEqual(res.data, [{ id: 'a' }])
  } finally { restore() }
})

test('a refusal Meta means is not retried', async () => {
  let calls = 0
  stub(async () => {
    calls++
    return { ok: false, status: 400, json: async () => ({ error: { message: 'Invalid token' } }) }
  })
  try {
    const res = await metaFetch('https://graph.facebook.com/x', { budget: startBudget(10_000) })
    assert.equal(calls, 1, 'a bad token is not a blip')
    assert.equal(res.error, 'Invalid token')
  } finally { restore() }
})

test('a call is not even started once the budget is gone', async () => {
  let calls = 0
  stub(async () => { calls++; return { ok: true, status: 200, json: async () => ({ data: [] }) } })
  try {
    const res = await metaFetch('https://graph.facebook.com/x', { budget: startBudget(0) })
    assert.equal(calls, 0)
    assert.match(res.error!, /Ran out of time/)
  } finally { restore() }
})

test('pagination stops when the budget runs low rather than running on', async () => {
  /* Twelve pages that each take a beat. The old code would have run all of
     them and been killed; this returns the pages it got, marked short. */
  let page = 0
  stub(async () => {
    page++
    await new Promise((r) => setTimeout(r, 120))
    return {
      ok: true, status: 200,
      json: async () => ({ data: [{ id: page }], paging: { next: 'https://graph.facebook.com/next' } }),
    }
  })
  try {
    const started = Date.now()
    const res = await metaFetchAll('https://graph.facebook.com/x', {
      budget: startBudget(1_800), maxPages: 100, retries: 0,
    })
    const took = Date.now() - started
    assert.ok(took < 2_600, `ran ${took}ms past its budget`)
    assert.ok(res.data.length > 0, 'kept the pages it managed to read')
    assert.ok(res.truncated, 'said it was short')
    assert.equal(res.error, null)
  } finally { restore() }
})

test('pages already read survive a failure on a later page', async () => {
  let page = 0
  stub(async (_url: string) => {
    page++
    if (page <= 2) {
      return {
        ok: true, status: 200,
        json: async () => ({ data: [{ id: page }], paging: { next: 'https://graph.facebook.com/next' } }),
      }
    }
    return { ok: false, status: 400, json: async () => ({ error: { message: 'Nope' } }) }
  })
  try {
    const res = await metaFetchAll('https://graph.facebook.com/x', {
      budget: startBudget(10_000), maxPages: 10, retries: 0,
    })
    assert.equal(res.data.length, 2, 'the good pages are kept')
    assert.equal(res.error, null, 'a partial read is not an error')
  } finally { restore() }
})

test('a first page that fails outright is reported, not silently empty', async () => {
  stub(async () => ({ ok: false, status: 400, json: async () => ({ error: { message: 'Invalid token' } }) }))
  try {
    const res = await metaFetchAll('https://graph.facebook.com/x', {
      budget: startBudget(10_000), maxPages: 10, retries: 0,
    })
    assert.deepEqual(res.data, [])
    assert.equal(res.error, 'Invalid token')
  } finally { restore() }
})

test('the whole fan-out stays inside one budget', async () => {
  /* Four sweeps in parallel, each hanging. However many there are, they
     finish together inside the one deadline — which is the property the
     per-call timeout never had. */
  stub(hangs())
  try {
    const budget = startBudget(1_500)
    const started = Date.now()
    const all = await Promise.all(
      ['adsets', 'campaigns', 'ads', 'insights'].map((label) =>
        metaFetchAll('https://graph.facebook.com/x', { budget, maxPages: 12, retries: 1, label }),
      ),
    )
    const took = Date.now() - started
    assert.ok(took < 2_500, `fan-out took ${took}ms`)
    for (const r of all) assert.deepEqual(r.data, [])
  } finally { restore() }
})
