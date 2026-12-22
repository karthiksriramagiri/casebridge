import { NextResponse } from 'next/server'
import twilio from 'twilio'

/* What a lead hears between saying "hello" and being bridged.

   Answering-machine detection needs two to four seconds to tell a person
   from a greeting, and the leg has to be holding something during that
   time.

   Silence, not music. The first version played a waltz, which is the
   single clearest signal a person can get that they have been robocalled
   — they hang up before AMD has finished deciding they were worth
   bridging. Two seconds of quiet reads as a bad connection, which is
   survivable; hold music does not.

   The pause is longer than AMD will ever take because the leg is released
   by being redirected — into the rep's conference if it wins the race, or
   hung up if it does not. Nothing here decides when that happens; the
   length is only a backstop so a leg cannot hang open if the redirect
   never arrives. */
export async function POST() {
  const twiml = new twilio.twiml.VoiceResponse()
  twiml.pause({ length: 20 })
  twiml.hangup()
  return new NextResponse(twiml.toString(), {
    headers: { 'Content-Type': 'text/xml' },
  })
}
