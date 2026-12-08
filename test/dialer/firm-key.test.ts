import test from 'node:test'
import assert from 'node:assert/strict'
import { resolveFirmKey } from '../../app/dialer/_lib/firm-key.ts'

/* One firm, several names.

   The DocuSeal chooser sends a key, the passenger form sends whatever the
   queue stored for the lead, and older callers send a display name. The
   queue holds 'blg' for Bernard Law while the template table is keyed
   'bernard', so a passenger contract on a Bernard Law lead resolved to no
   template and 400'd every time. */

test('the queue\'s own firm slugs resolve', () => {
  // These three are exactly what dialer_attempts.firm holds today.
  assert.equal(resolveFirmKey('lhp'), 'lhp')
  assert.equal(resolveFirmKey('jm'), 'jm')
  assert.equal(resolveFirmKey('blg'), 'bernard')
})

test('the chooser keys still resolve to themselves', () => {
  for (const k of ['lhp', 'lhp_s', 'jm', 'cowen', 'fears', 'bernard', 'eb', 'dkl']) {
    assert.equal(resolveFirmKey(k), k === 'lhp_s' ? 'lhp_s' : k, k)
  }
})

test('display names resolve', () => {
  assert.equal(resolveFirmKey('Bernard Law'), 'bernard')
  assert.equal(resolveFirmKey('Larry H. Parker'), 'lhp')
  assert.equal(resolveFirmKey('Jacoby & Meyers'), 'jm')
  assert.equal(resolveFirmKey('DK Law'), 'dkl')
  assert.equal(resolveFirmKey('Fears Law'), 'fears')
})

test('Bernard Law under every spelling it travels as', () => {
  for (const s of ['bl', 'blg', 'BLG', ' Bernard Law ', 'bernard']) {
    assert.equal(resolveFirmKey(s), 'bernard', s)
  }
})

test('Ed Bernstein answers to both its codes', () => {
  assert.equal(resolveFirmKey('eb'), 'eb')
  assert.equal(resolveFirmKey('ebl'), 'eb')
})

test('the substring fallbacks still work and cannot hijack an exact code', () => {
  assert.equal(resolveFirmKey('LARRY H PARKER [CA]'), 'lhp')
  assert.equal(resolveFirmKey('fears dudley'), 'fears')
  // 'blg' must not be swallowed by any looser rule.
  assert.equal(resolveFirmKey('blg'), 'bernard')
})

test('an unknown firm passes through rather than guessing', () => {
  assert.equal(resolveFirmKey('something else'), 'something else')
  assert.equal(resolveFirmKey(''), '')
})
