// Shared GHL custom field config — single source of truth for field IDs.
// Previously duplicated in contacts/[id]/route.ts and ai-summary/generate.ts.

// Key selection, headers and pipeline access live in @/lib/ghl-pipelines so
// every GHL caller shares one cache and one notion of which token to use.
export { GHL_BASE, GHL_LOCATION_ID, ghlHeaders } from '@/lib/ghl-pipelines'

// GHL custom field ID → human label (superset of all intake-relevant fields)
export const CF_LABELS: Record<string, string> = {
  CquRmjr60UaEIjP9DD2F: 'Date of Accident',
  YKk0RFckpkrdvYTVVNkg: 'When Did Accident Happen',
  EwUs6rGuVeanDDP90agm: 'Accident State',
  '91X4LCiQ53bPjS52i0sg': 'City of Accident',
  ANMwrqQQmh1RcTr34HDC: 'Accident Location',
  '4FY0cD8CIVa85yPRFUDI': 'Estimated Time of Accident',
  hCnqQXqDrNKJs05Ddcm6: 'Injury Description',
  wwtqKVAfuc6cCCry1sPg: 'Injury Description (alt)',
  rgjapMT8juA3asip8zNl: 'Injuries Sustained',
  '5VwvlYSs6mUbidJTi8dt': 'Incident Notes',
  '5TGTevlEmHJ74SnDxRYh': 'Has Attorney?',
  u4Lay3oKulSMOwZilE3a: 'Worked With Law Firm?',
  s5WfL5WGmy99OgqaYpU9: 'Current Attorney / Firm',
  YtZUdIItzykXRn1RXCJn: 'Were You At Fault',
  uOv0RRRrEGgGo1eY1lp7: 'Were You At Fault? (alt)',
  '5yRuMLPI3s9YAYKt5xXy': 'Ambulance Involved',
  fakaJ96RTgbuv3lS8cnN: 'Vehicle Damaged?',
  mZRX8UhpoFh3qQxqbtDo: 'Were You Insured?',
  it3evcqCdkzSU0ubO1qn: 'Accepted Insurance Money?',
  NKTAnB2vDMMxs5BsEOJX: 'Vehicle Info',
  nHz4hxklQ5GhDE0KD1Jj: 'Vehicle Damage Description',
  ytrqG1b0D1BVXf0tPtaY: 'License Plate',
  u42ugUuWhr2NI64HW0uI: 'Vehicle Location',
  swvVdZRlyMpVxrO9sLsK: 'Passengers in Vehicle',
  TVyGWg5Ofpd1pUHTcAL2: 'Hospital / Facility',
  pxWLySNlVJrxySNsmUY3: 'Treatment Since Accident',
  hH9PxVS7xbpVqdXClUmU: 'Police Report #',
  zy3E3xzsezWpYfbyGnTW: 'Police Report Completed',
  JjOQB8FzbL3oWKTv87ge: "Client's Auto Insurance",
  KLl22odyp1f3TDs60zGh: "At-Fault Driver's Insurance",
  M9aUntlXM7l892OCoaUW: 'At-Fault Driver Info',
  YO3Pu5k1EK2q1cFFspnz: 'Witnesses / Video',
  dd7SAkCv7ffp1BnOsldH: "Client's Address",
  RA5qCQ7Eh9HKodl508vL: "Driver's License",
  tIy7Mj5kC1TnlyxEku5h: 'Emergency Contact',
  '6OVNq09HPO43c4Kijj5b': 'Parent/Guardian Name',
  SIqbCmbaNJW1HuZNOim4: 'Relationship to Client',
  ZmG154FohYzWRAFRuMnb: 'Reason Not Qualified',
  cRez6XhQX572JOE7rbep: 'Case Manager Appt Time',
  X6tTJYIWHS1PYiKQZxFq: 'PC Call Back Time',
  u4vacrNyMO0BvdrRkkMd: 'Closer',
  Cpr0DHgInsCyzAGfizPB: 'Follow Up Message Sent',
  DTgEC1i5V7T5GiuwPVV7: 'Phone Line Type',
  MN6t73d2QXKnowN5uRAi: 'Phone Carrier',
  mUC78HfvlR4Gcpu77rY2: 'Phone Valid',
  ex7DLJASpIK62235gARn: 'Phone Is Valid',
  uAjdBFB5bzEUJvwJw3bJ: 'Phone Activity Score',
}

// Fields Claude should extract from transcripts/SMS.
// Matches the required intake form fields in the Signed/Sent pipeline.
// "dateOfBirth" is a standard GHL contact field (not custom) — handled separately in intake-fill.
export const INTAKE_FIELDS: Record<string, { label: string; hint: string }> = {
  // Required intake questions
  '5VwvlYSs6mUbidJTi8dt': { label: 'Incident Notes',                hint: 'Plain high-level overview of how the accident happened and the surrounding facts. No quotes from the call. Only what was actually asked and answered — never weather, road conditions or anything else nobody raised.' },
  tIy7Mj5kC1TnlyxEku5h:  { label: 'Emergency Contact',             hint: 'Name and phone number of emergency contact person' },
  CquRmjr60UaEIjP9DD2F:  { label: 'Date of Accident',              hint: 'Date in YYYY-MM-DD format' },
  u4Lay3oKulSMOwZilE3a:  { label: 'Worked With Law Firm?',         hint: 'Did they actually SIGN with a firm for this accident? "Yes" or "No" — talking to one, or being called by one, is "No".' },
  s5WfL5WGmy99OgqaYpU9:  { label: 'Current Attorney / Firm',       hint: 'If they did not sign with a firm: exactly "N/A". If they did: the firm name followed by the reason they are leaving in brackets, e.g. "Smith Law (not returning calls)".' },
  zy3E3xzsezWpYfbyGnTW:  { label: 'Police Report Completed',       hint: '"Yes" or "No"' },
  hH9PxVS7xbpVqdXClUmU:  { label: 'Police Report #',               hint: 'Police report number and department name' },
  YO3Pu5k1EK2q1cFFspnz:  { label: 'Witnesses / Video',             hint: 'Witness names, contact info, or mention of dash cam / surveillance video' },
  rgjapMT8juA3asip8zNl:  { label: 'Injuries Sustained',            hint: 'List of specific injuries: back pain, neck pain, whiplash, headaches, shoulder pain, etc.' },
  '5yRuMLPI3s9YAYKt5xXy': { label: 'Ambulance Involved',           hint: '"Yes" or "No"' },
  TVyGWg5Ofpd1pUHTcAL2:  { label: 'Hospital / Facility',           hint: 'Name of hospital or medical facility taken to' },
  pxWLySNlVJrxySNsmUY3:  { label: 'Treatment Since Accident',      hint: 'Any medical treatment received since the accident (chiropractor, ER follow-up, physical therapy, etc.)' },
  fakaJ96RTgbuv3lS8cnN:  { label: 'Vehicle Damaged?',              hint: '"Yes" or "No"' },
  mZRX8UhpoFh3qQxqbtDo:  { label: 'Were You Insured?',             hint: '"Yes" or "No"' },
  it3evcqCdkzSU0ubO1qn:  { label: 'Accepted Insurance Money?',     hint: '"Yes" or "No"' },
  KLl22odyp1f3TDs60zGh:  { label: "At-Fault Driver's Insurance",   hint: 'The carrier name and any policy/claim detail given. If coverage was confirmed but the carrier was not named, "Confirmed Insured". Otherwise "Pending confirmation". Never "not mentioned".' },
  JjOQB8FzbL3oWKTv87ge:  { label: "Client's Auto Insurance",       hint: 'The carrier name and any policy/claim detail given. If coverage was confirmed but the carrier was not named, "Confirmed Insured". Otherwise "Pending confirmation". Never "not mentioned".' },
  // Additional fields
  '91X4LCiQ53bPjS52i0sg': { label: 'City of Accident',             hint: 'City where the accident happened' },
  X6tTJYIWHS1PYiKQZxFq:  { label: 'PC Call Back Time',             hint: 'Must START with the word "at" — this drops into a sentence in the email. e.g. "at anytime between 2PM - 5PM", "at 12PM on 12/15".' },
  dd7SAkCv7ffp1BnOsldH:  { label: "Client's Address",              hint: 'Client\'s home address' },
  RA5qCQ7Eh9HKodl508vL:  { label: "Driver's License",              hint: 'The licence number and state if given, otherwise exactly "Pending". Nothing else.' },
  NKTAnB2vDMMxs5BsEOJX:  { label: 'Vehicle Info',                  hint: 'The exact vehicle (year, make, model, colour) if stated. Otherwise whose vehicle it was: "Client\'s vehicle", "Friend\'s vehicle", "Mother\'s vehicle", etc.' },
  ytrqG1b0D1BVXf0tPtaY:  { label: 'License Plate',                 hint: 'The plate number if given, otherwise exactly "Pending". Nothing else.' },
  u42ugUuWhr2NI64HW0uI:  { label: 'Vehicle Location',              hint: 'Either "Towed away" or "With [person]" — e.g. "With client", "With mother". Nothing else.' },
  nHz4hxklQ5GhDE0KD1Jj:  { label: 'Vehicle Damage Description',    hint: 'Where and how the vehicle was damaged (rear-end damage, front bumper, driver side, etc.). ALWAYS fill this when damage is described anywhere in the evidence or visible in a photo.' },
  '4FY0cD8CIVa85yPRFUDI': { label: 'Estimated Time of Accident',   hint: 'Time of day the accident occurred (e.g. "3:00 PM", "morning", "around 5pm"), otherwise exactly "Not specified".' },
  swvVdZRlyMpVxrO9sLsK:  { label: 'Passengers in Vehicle',         hint: 'Number of passengers and their names if mentioned' },
  ANMwrqQQmh1RcTr34HDC:  { label: 'Accident Location',             hint: 'Just the place — a street, intersection, freeway or city. No retelling of how the client described getting there. With nothing more specific, use the City of Accident value.' },
  M9aUntlXM7l892OCoaUW:  { label: 'At-Fault Driver Info',          hint: 'Name, description, or any details about the at-fault driver' },
}

/* Fields that carry their own wording when the evidence is silent.

   Everything else falls back to the generic "Not discussed — needs follow-up"
   marker, which is right for a field nobody has a convention for and wrong
   for these: the firm reads them on a form where "Pending" is a status and a
   sentence of apology is noise. The prompt asks for these too, but the value
   is forced here as well — a model that forgets, or that answers null, must
   not be able to put the generic marker into a field with a house style. */
export const FIELD_PLACEHOLDERS: Record<string, string> = {
  RA5qCQ7Eh9HKodl508vL:   'Pending',               // Driver's License
  ytrqG1b0D1BVXf0tPtaY:   'Pending',               // License Plate
  '4FY0cD8CIVa85yPRFUDI': 'Not specified',         // Estimated Time of Accident
  JjOQB8FzbL3oWKTv87ge:   'Pending confirmation',  // Client's Auto Insurance
  KLl22odyp1f3TDs60zGh:   'Pending confirmation',  // At-Fault Driver's Insurance
  s5WfL5WGmy99OgqaYpU9:   'N/A',                   // Current Attorney / Firm
}

// Reverse map: label → field ID
export const CF_IDS: Record<string, string> = Object.fromEntries(
  Object.entries(CF_LABELS).map(([id, label]) => [label, id])
)
