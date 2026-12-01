import test from 'node:test'
import assert from 'node:assert/strict'
import {
  CALLABLE_STAGES, isCallableStage, isNeverCallStage, NEVER_CALL_STAGES, isFresh,
} from '../../app/dialer/_lib/queue-rules.ts'

/* Two stages the floor must never dial.

   New Lead belongs to whoever works it first, not to the dialer. Pending
   Send is paperwork already out the door. Both have to hold in two places:
   the sweep that builds the plan, and the handout that gives a rep a number
   — because a lead can move into one of these stages after its attempt was
   planned, and the row keeps the stage it was planned against. */

test('New Lead is not a stage the queue sweeps', () => {
  assert.equal(isCallableStage('New Lead'), false)
  assert.equal(isCallableStage('new lead'), false)
  assert.ok(!CALLABLE_STAGES.includes('new lead' as never))
})

test('Pending Send is not a stage the queue sweeps', () => {
  assert.equal(isCallableStage('Pending Send'), false)
  assert.equal(isCallableStage('pending send'), false)
})

test('both are refused again on the way out to a rep', () => {
  for (const s of ['New Lead', 'new lead', 'Pending Send', 'pending send']) {
    assert.equal(isNeverCallStage(s), true, `${s} must never be dialled`)
  }
  // The finished and the ruled-out travel with them.
  for (const s of ['Signed/Sent', 'Not Qualified', 'Replacement']) {
    assert.equal(isNeverCallStage(s), true, s)
  }
})

test('the stages the floor does work are untouched', () => {
  for (const s of ['No Response', 'Follow Up Required', 'Chase', 'Contract Sent', 'MIA', 'Appointment Scheduled']) {
    assert.equal(isCallableStage(s), true, `${s} should still be called`)
    assert.equal(isNeverCallStage(s), false, `${s} should not be blocked`)
  }
})

test('casing and padding cannot smuggle a blocked stage through', () => {
  for (const s of ['  NEW LEAD  ', 'New   Lead'.replace(/\s+/g, ' '), 'PENDING SEND']) {
    assert.equal(isCallableStage(s), false, s)
  }
  assert.equal(isNeverCallStage('  pending send '), true)
})

test('freshness no longer promotes a New Lead', () => {
  const justNow = new Date().toISOString()
  // Still fresh where it is still worked.
  assert.equal(isFresh(justNow, 'no response'), true)
  // Never fresh where it is never called.
  assert.equal(isFresh(justNow, 'new lead'), false)
  assert.equal(isFresh(justNow, 'pending send'), false)
})

test('an unknown stage is not callable by accident', () => {
  for (const s of ['', null, undefined, 'Something New']) {
    assert.equal(isCallableStage(s as string), false)
  }
})

test('every never-call stage is absent from the callable list', () => {
  for (const s of NEVER_CALL_STAGES) {
    assert.ok(!CALLABLE_STAGES.includes(s as never), `${s} is in both lists`)
  }
})
