import test from 'node:test'
import assert from 'node:assert/strict'
import { billableHoursForDay } from '../../lib/pay.ts'

/* Hours that were paid twice.

   The timeclock lets a session stay open while another is started, so a day
   could hold a sixteen-hour span and a one-hour span sitting inside it. The
   old sum counted both. These pin the rule: a day is worth the time it
   actually covers, however many rows describe it. */

const at = (h: number, m = 0) =>
  new Date(Date.UTC(2026, 10, 21, h, m)).toISOString()

const entry = (a: string, b: string | null) => ({ clock_in: a, clock_out: b })

test('separate sessions still add up', () => {
  const h = billableHoursForDay([
    entry(at(9), at(12)),
    entry(at(13), at(17)),
  ])
  assert.equal(h, 7)
})

test('a session wholly inside another is not paid twice', () => {
  /* Camilo, Sat Nov 21: 6:01 AM–10:30 PM with a 9:18–10:21 PM session
     inside it. Counted separately that day read 17.50h; the time actually
     covered is 16.48h, which floors to 16.45. */
  const h = billableHoursForDay([
    entry(at(21, 18), at(22, 21)),
    entry(at(6, 1), at(22, 30)),
  ])
  const alone = billableHoursForDay([entry(at(6, 1), at(22, 30))])
  assert.equal(h, alone)
  assert.equal(h, 16.45)
})

test('a partial overlap counts the union, not the sum', () => {
  // 9:40 PM–10:50 PM against a span ending 10:33 PM: 17 minutes are new.
  const h = billableHoursForDay([
    entry(at(6, 1), at(22, 33)),
    entry(at(21, 40), at(22, 50)),
  ])
  // 6:01 AM → 10:50 PM is 16.816h, floored to 16.80.
  assert.equal(h, 16.8)
})

test('three rows describing one stretch are one stretch', () => {
  // Camilo, Wed Nov 25 — the day that read 17.80h.
  const h = billableHoursForDay([
    entry(at(19, 18), at(19, 27)),
    entry(at(21, 40), at(22, 50)),
    entry(at(6, 1), at(22, 33)),
  ])
  assert.equal(h, 16.8)
  assert.ok(h < 17.8, 'the old sum was 17.80')
})

test('touching sessions merge rather than each losing a rounding slice', () => {
  const split = billableHoursForDay([
    entry(at(9), at(12, 2)),
    entry(at(12, 2), at(15)),
  ])
  assert.equal(split, billableHoursForDay([entry(at(9), at(15))]))
  assert.equal(split, 6)
})

test('an open session runs to now, and still merges', () => {
  const now = Date.UTC(2026, 10, 21, 18)
  const h = billableHoursForDay([
    entry(at(9), null),
    entry(at(10), at(11)),
  ], now)
  assert.equal(h, 9)
})

test('tiny sessions are ignored, but not when they extend a real one', () => {
  assert.equal(billableHoursForDay([entry(at(9), at(9, 2))]), 0)
  // Two minutes tacked onto the end of a real span are part of it.
  const h = billableHoursForDay([
    entry(at(9), at(12)),
    entry(at(12), at(12, 2)),
  ])
  assert.equal(h, 3)
})

test('a row that ends before it starts cannot shorten the day', () => {
  const h = billableHoursForDay([
    entry(at(9), at(17)),
    entry(at(14), at(10)),
  ])
  assert.equal(h, 8)
})

test('order of the rows makes no difference', () => {
  const rows = [
    entry(at(21, 40), at(22, 50)),
    entry(at(6, 1), at(22, 33)),
    entry(at(19, 18), at(19, 27)),
  ]
  const forward = billableHoursForDay(rows)
  const reversed = billableHoursForDay([...rows].reverse())
  assert.equal(forward, reversed)
})
