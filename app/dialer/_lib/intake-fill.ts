// Auto-fill GHL intake fields by reading call transcripts + SMS and extracting
// structured data via Claude. Writes back to GHL contact custom fields.
// Only fills empty fields — never overwrites existing values.
// NEVER adds or modifies tags — only fills fields.

import Anthropic from '@anthropic-ai/sdk'
import { createClient } from '@supabase/supabase-js'
import { GHL_BASE, ghlHeaders, INTAKE_FIELDS, FIELD_PLACEHOLDERS } from './ghl-fields'
import { getConversationData, fetchImageAsBase64 } from './ghl-conversations'
import { getFieldDefs, coerceValue, describeConstraints } from './ghl-field-types'

function supabaseAdmin() {
  return createClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.SUPABASE_SERVICE_ROLE_KEY!
  )
}

export interface IntakeFillResult {
  contactId:   string
  contactName: string
  firm:        string | null
  extracted:   Record<string, string | null>   // label → extracted value
  written:     Record<string, string>          // label → value written to GHL
  skipped:     Record<string, string>          // label → existing value (not overwritten)
  flags:       string[]
  summary:     string
  error?:      string
}

// ── Build the Claude system prompt ──────────────────────────────────────────

function buildSystemPrompt(
  constraints = '',
  subject: IntakeFillOptions['subject'] = null,
): string {
  const fieldLines = Object.entries(INTAKE_FIELDS).map(([id, { label, hint }]) =>
    `- "${id}" (${label}): ${hint}`
  ).join('\n')

  /* A passenger case is built from the SAME call — the driver did the
     talking. The crash facts are shared, but the injuries, treatment and
     personal details must be the passenger's, and the model will default to
     the caller's unless told plainly whose form this is. */
  const subjectBlock = subject ? `

WHOSE FORM THIS IS — READ THIS FIRST:
This form is for ${subject.name}${subject.relationship ? `, the ${subject.relationship}` : ''}, who was in the vehicle. It is NOT for the person doing the talking on the call.

- Crash facts are shared by everyone in the vehicle — date, time, location, how it happened, the other driver, insurance, police report. Extract these normally.
- Anything personal to an individual must be ${subject.name}'s: their injuries, their symptoms, their treatment and providers, their date of birth, their contact details, whether THEY went to hospital.
- The caller may describe their own injuries at length and mention ${subject.name}'s only in passing. Take only what is said about ${subject.name}. Do not copy the caller's injuries across.
- If something personal to ${subject.name} is never stated, return null for it. A passenger case with honest gaps is worth more than one filled with the driver's facts.` : ''

  return `You are an intake assistant for a personal injury law firm. You will be given call transcripts, SMS messages, and any photos the client texted in, from conversations with a potential client who has signed a retainer agreement.
${subjectBlock}

Your job is to extract intake information to fill out the case form. Follow these rules strictly:

EXTRACTION RULES:
1. Extract ONLY facts that are explicitly stated or clearly communicated in the transcripts/messages, or plainly visible in an attached photo.
2. Never guess, infer, or make up information. If something is not discussed, use null — except for the placeholder fields listed below, which always carry their placeholder instead.
3. For Yes/No fields, only use "Yes" or "No" — nothing else.
4. For dates, use YYYY-MM-DD format (e.g. 2026-08-28).
5. For Injuries Sustained, list each injury mentioned (e.g. "Back pain, neck pain, shoulder pain").
6. For Police Report #, include the report number AND department if both mentioned (e.g. "Report #24-12345, La Habra PD").

INCIDENT NOTES — the intake notes a firm reads first:
- A short, high-level overview in your own words: how the accident happened, then the
  other facts that matter. Plain sentences, no headings, no bullet list.
- NEVER quote the client. Not a phrase, not a fragment, no quotation marks anywhere.
  Summarise what happened instead of reproducing how they said it.
- Write ONLY about what was actually asked and answered. Do not mention weather, road
  conditions, lighting, traffic, speed or anything else nobody raised. A fact that was
  never discussed is not "unknown" or "not mentioned" — it is simply left out.
- Do not pad it with everything in the transcript. Short of complete beats long and
  padded; a reviewer should take it in at a glance.

FIELDS THAT ARE NEVER LEFT EMPTY — these take a fixed placeholder instead of null,
and the placeholder is the whole value. "Not mentioned", "Unknown", "N/A" and your
own wording are all wrong here:
- Driver's License  → the number and state, or exactly "Pending"
- License Plate     → the plate, or exactly "Pending"
- Estimated Time of Accident → the time, or exactly "Not specified"
- Client's Auto Insurance and At-Fault Driver's Insurance → the carrier (plus any
  policy or claim number given); or "Confirmed Insured" when coverage was confirmed
  but no carrier was named; or "Pending confirmation" when it was not established.
  Read carefully before settling for "Pending confirmation" — a carrier named once in
  passing, anywhere in a call, a text or a photo of a card, is the answer.

HOW SPECIFIC FIELDS MUST BE WRITTEN:
- Worked With Law Firm? means: have they actually SIGNED with a firm for this accident.
  Yes or No. Having spoken to one, been called by one, or considered one is "No".
- Current Attorney / Firm follows from it. No → exactly "N/A". Yes → the firm's name
  with the reason they are leaving in brackets, e.g. "Smith Law (not returning calls)".
- PC Call Back Time MUST start with the word "at" — it is dropped into a sentence in
  the email. "at anytime between 2PM - 5PM", "at 12PM on 12/15". Never a bare time.
- Vehicle Info: the exact vehicle (year, make, model, colour) when stated. Otherwise
  whose vehicle it was — "Client's vehicle", "Friend's vehicle", "Mother's vehicle".
- Vehicle Location: either "Towed away" or "With [person]" ("With client", "With
  mother"). Not a tow yard address, not a narrative.
- Vehicle Damage Description: fill this whenever damage is described anywhere in the
  evidence or visible in a photo. It is missed often — go looking for it before
  returning null.
- Accident Location: the place only — street, intersection, freeway or city. Do not
  retell the client's description of where they were heading or what they passed. With
  nothing more specific than the city, use the City of Accident value.

COVERAGE — work every field:
- Go through the field list one at a time and search all the evidence for it before
  deciding nothing is there. Most "missing" fields are actually answered somewhere in
  a call, a text, or a photo.
- Answer from context when the context genuinely settles it. "I drove myself to the ER"
  answers Ambulance Involved as "No". "I was by myself" answers Passengers as "None".
- If a partial answer exists, give the partial answer rather than null — "Pending, report
  not yet released" is far more useful to a reviewer than an empty field.
- Only use null when the evidence truly says nothing about that field, and add a flag
  saying what still needs to be asked. The placeholder fields above are the exception:
  they take their placeholder, never null.
- Never invent a fact to fill a field. A wrong value is worse than a gap.

PHOTOS:
- Photos are attached as images at the start of the message when the client sent any.
- Read them for: vehicle damage, license plate numbers, vehicle make/model/colour,
  visible injuries, police report paperwork, and insurance cards.
- Transcribe a plate or policy number only if you can read every character with
  confidence. A misread plate is worse than a blank field — leave it null and flag it.
- A photo showing damage is enough to answer "Vehicle Damaged?" and to describe the
  damage, but do not infer fault, speed, or injury severity from a photo.

CUSTOM FIELDS TO EXTRACT (use the field ID as JSON key):
${fieldLines}

STANDARD FIELD (use "dateOfBirth" as the JSON key):
- "dateOfBirth": Client's date of birth in YYYY-MM-DD format

ALSO INCLUDE:
- "_summary": A 4-6 sentence plain-English intake summary a paralegal can read in 15 seconds to decide if this case is ready to send to the firm.
- "_flags": An array of short strings for anything needing human attention: missing critical info (date of accident, injuries, fault), inconsistent dates, possible red flags, statute of limitations concerns, prior attorney involvement, etc.

${constraints ? `\nFIELD FORMAT RULES — values outside these are rejected and the field stays empty:\n${constraints}\n` : ''}
Respond with ONLY a raw JSON object. No markdown fences, no commentary, no explanation.`
}


/**
 * Pull the first complete JSON object out of a model response.
 *
 * Stripping code fences isn't enough — a response can carry a preamble or
 * trailing commentary, which made JSON.parse fail with "Unexpected
 * non-whitespace character after JSON" and lose the whole extraction. Walk the
 * braces instead, ignoring any that sit inside strings.
 */
function extractJsonObject(raw: string): string | null {
  const text = raw.replace(/```json?\s*|```/g, '')
  const start = text.indexOf('{')
  if (start === -1) return null

  let depth = 0
  let inString = false
  let escaped = false

  for (let i = start; i < text.length; i++) {
    const ch = text[i]
    if (escaped) { escaped = false; continue }
    if (ch === '\\') { escaped = true; continue }
    if (ch === '"') { inString = !inString; continue }
    if (inString) continue
    if (ch === '{') depth++
    else if (ch === '}') {
      depth--
      if (depth === 0) return text.slice(start, i + 1)
    }
  }
  return null
}

// ── Gather all available data for a contact ─────────────────────────────────

async function gatherData(contactId: string) {
  const db = supabaseAdmin()
  const hdrs = ghlHeaders('sendcase')

  // Our dialer's own records plus GHL's — a case often has calls that never
  // went through our dialer, and the photos people text in live only in GHL.
  const [ghlRes, { data: transcripts }, { data: messages }, convo] = await Promise.all([
    fetch(`${GHL_BASE}/contacts/${contactId}`, { headers: hdrs, cache: 'no-store' }),
    db.from('dialer_transcripts')
      .select('full_text, utterances, completed_at')
      .eq('contact_id', contactId)
      .eq('status', 'completed')
      .order('completed_at', { ascending: true }),
    db.from('dialer_messages')
      .select('direction, body, created_at')
      .eq('contact_id', contactId)
      .order('created_at', { ascending: true }),
    getConversationData(contactId),
  ])

  let contact: any = null
  if (ghlRes.ok) {
    const data = await ghlRes.json()
    contact = data.contact ?? data
  }

  return {
    contact,
    transcripts: transcripts ?? [],
    messages: messages ?? [],
    ghlCalls: convo.callTranscripts,
    images: convo.images,
  }
}

/* House style the prompt asks for, applied again on the way out.

   PC Call Back Time is read into a sentence in the firm's email — "We can
   reach them ___" — so it has to begin with "at". The model is told, and
   mostly complies, but a bare "2PM - 5PM" slipping through is a sentence a
   human then fixes by hand, which is the whole thing this is meant to stop.

   A value that already starts with "at" is left alone, and so is one that is
   a placeholder rather than a time. */
const CALLBACK_FIELD = 'X6tTJYIWHS1PYiKQZxFq'

function normaliseValue(fieldId: string, value: string): string {
  if (fieldId !== CALLBACK_FIELD || !value) return value
  if (/^at\b/i.test(value)) return value
  if (Object.values(FIELD_PLACEHOLDERS).includes(value)) return value
  return `at ${value}`
}

// ── Build existing field values map ─────────────────────────────────────────

function getExistingValues(contact: any): { custom: Record<string, string>; dob: string | null } {
  const custom: Record<string, string> = {}
  let dob: string | null = null

  // Standard DOB field
  if (contact?.dateOfBirth) {
    dob = contact.dateOfBirth
  }

  // Custom fields
  if (contact?.customFields) {
    for (const cf of contact.customFields) {
      if (!(cf.id in INTAKE_FIELDS)) continue
      const val = cf.value ?? cf.fieldValue
      if (val !== null && val !== undefined && String(val).trim() !== '') {
        custom[cf.id] = String(val)
      }
    }
  }

  return { custom, dob }
}

// ── Build the context string for Claude ─────────────────────────────────────

function buildContext(
  contact: any,
  existing: Record<string, string>,
  existingDob: string | null,
  transcripts: any[],
  messages: any[],
  ghlCalls: { text: string; dateAdded: string | null; direction: string | null }[] = [],
  imageCount = 0,
  overwrite = false
): string {
  const sections: string[] = []

  // Contact basics
  if (contact) {
    const name = contact.name ?? `${contact.firstName ?? ''} ${contact.lastName ?? ''}`.trim()
    const phone = contact.phone ?? ''
    const email = contact.email ?? ''
    sections.push(`CLIENT: ${name} | Phone: ${phone} | Email: ${email}`)
  }

  // Already-filled fields (so Claude can see what's known and avoid re-extracting)
  const filledLines: string[] = []
  if (existingDob) filledLines.push(`Date of Birth: ${existingDob}`)
  for (const [id, val] of Object.entries(existing)) {
    const label = INTAKE_FIELDS[id]?.label ?? id
    filledLines.push(`${label}: ${val}`)
  }
  if (filledLines.length > 0) {
    // In overwrite mode these are a starting point to verify and improve, not a
    // no-go list. Telling the model "already filled, do not re-extract" made it
    // return almost nothing on a second pass over the same contact.
    sections.push(
      overwrite
        ? `CURRENT INTAKE FIELD VALUES (extract every field fresh from the evidence; ` +
          `correct these where the evidence supports a better or fuller answer, and ` +
          `repeat them when they are already right):\n${filledLines.join('\n')}`
        : `EXISTING INTAKE FIELDS (already filled — do not re-extract these):\n${filledLines.join('\n')}`
    )
  }

  if (imageCount > 0) {
    sections.push(
      `PHOTOS: ${imageCount} image(s) the client texted in are attached to this message. ` +
      `Read them for vehicle damage, license plates, make/model, visible injuries, ` +
      `police report paperwork, and insurance cards. Only record what you can actually ` +
      `see — if a plate or document is blurry or cut off, leave the field blank and flag it.`
    )
  }

  // Call transcripts
  if (transcripts.length > 0) {
    const txText = transcripts.map((tx, i) => {
      const date = tx.completed_at ? new Date(tx.completed_at).toLocaleDateString() : 'unknown date'
      if (tx.utterances && Array.isArray(tx.utterances) && tx.utterances.length > 0) {
        // Deepgram rows store { speaker, transcript, start, end } — `speaker` is
        // a label like "Agent"/"Customer", not an index. Reading u.text and
        // comparing u.speaker === 0 rendered every line as "Lead: undefined",
        // silently discarding whole call transcripts.
        const lines = tx.utterances
          .map((u: any) => {
            const said = String(u.transcript ?? u.text ?? '').trim()
            if (!said) return ''
            const who =
              typeof u.speaker === 'number'
                ? (u.speaker === 0 ? 'Agent' : 'Lead')
                : String(u.speaker ?? 'Speaker')
            return `${who}: ${said}`
          })
          .filter(Boolean)
          .join('\n')
        if (lines) return `Call ${i + 1} (${date}):\n${lines}`
      }
      return `Call ${i + 1} (${date}):\n${tx.full_text ?? ''}`
    }).join('\n\n')
    sections.push(`CALL TRANSCRIPTS:\n${txText}`)
  }

  // Calls that happened in GHL rather than through our dialer — for many cases
  // this is the only recorded conversation that exists.
  if (ghlCalls.length > 0) {
    const ghlText = ghlCalls.map((c, i) => {
      const date = c.dateAdded ? new Date(c.dateAdded).toLocaleDateString() : 'unknown date'
      const dir = c.direction === 'inbound' ? 'inbound' : 'outbound'
      return `GHL Call ${i + 1} (${date}, ${dir}):\n${c.text}`
    }).join('\n\n')
    sections.push(`GHL CALL TRANSCRIPTS:\n${ghlText}`)
  }

  // SMS messages
  if (messages.length > 0) {
    const smsText = messages.map(m =>
      `${m.direction === 'inbound' ? 'Lead' : 'Rep'}: ${m.body}`
    ).join('\n')
    sections.push(`SMS MESSAGES:\n${smsText}`)
  }

  return sections.join('\n\n---\n\n')
}

// ── Main entry point ────────────────────────────────────────────────────────

/* How a run differs from the ordinary nightly fill.

   `fresh`    — treat every intake field as blank before extracting, so a
                value typed early and never corrected cannot survive. The
                ordinary run is conservative by design; a redo is asked for
                precisely because what is there is wrong.

   `subject`  — whose intake this is. By default the contact themselves; name
                a passenger and the extraction is re-pointed at that person,
                answering "what are THEIR injuries, THEIR treatment" from the
                same call. The crash facts — date, location, police report,
                other driver — are shared and come out the same either way. */
export interface IntakeFillOptions {
  fresh?: boolean
  subject?: { name: string; relationship?: string } | null
}

export async function runIntakeFill(
  contactId: string,
  opts: IntakeFillOptions = {},
): Promise<IntakeFillResult> {
  const db = supabaseAdmin()
  const result: IntakeFillResult = {
    contactId,
    contactName: '',
    firm: null,
    extracted: {},
    written: {},
    skipped: {},
    flags: [],
    summary: '',
  }

  // 1. Gather data
  const { contact, transcripts, messages, ghlCalls, images } = await gatherData(contactId)

  if (contact) {
    result.contactName = contact.name ?? `${contact.firstName ?? ''} ${contact.lastName ?? ''}`.trim()
  }

  if (opts.subject) {
    result.flags.push(`Intake re-run for ${opts.subject.name}${opts.subject.relationship ? ` (${opts.subject.relationship})` : ''} — fields now describe them, not the caller`)
  }

  // Resolve firm from tags (e.g. "lhp - ps" → "lhp")
  const tags: string[] = contact?.tags ?? []
  const psTag = tags.find(t => t.endsWith(' - ps'))
  if (psTag) {
    result.firm = psTag.replace(' - ps', '').trim()
  }

  // Any one of these is enough to work from. This used to check only our own
  // dialer's records, so a case whose entire history lived in GHL — which is
  // most of them — bailed out here with "no data".
  const haveEvidence =
    transcripts.length > 0 || messages.length > 0 || ghlCalls.length > 0 || images.length > 0
  if (!haveEvidence) {
    result.error = 'No transcripts, SMS, GHL calls, or photos found for this contact'
    result.flags = ['No conversation data available — cannot extract intake fields']
    await saveResult(db, result)
    return result
  }

  // 2. Build existing values + context
  const { custom: existingRaw, dob: existingDobRaw } = getExistingValues(contact)

  /* A fresh run must not see the current values at all. They are fed to the
     model as "already known" context, so leaving them in place invites it to
     restate a wrong date rather than re-read the call. */
  const existing = opts.fresh ? {} : existingRaw
  const existingDob = opts.fresh ? null : existingDobRaw

  const OVERWRITE_MODE = opts.fresh || process.env.INTAKE_FILL_OVERWRITE !== '0'
  // GHL silently drops values that don't fit a field's type, so we need the
  // definitions both to instruct the model and to validate before writing.
  const fieldDefs = await getFieldDefs()
  const context = buildContext(
    contact, existing, existingDob, transcripts, messages, ghlCalls, images.length, OVERWRITE_MODE
  )

  // 3. Call Claude
  const anthropicKey = process.env.ANTHROPIC_API_KEY
  if (!anthropicKey) {
    result.error = 'ANTHROPIC_API_KEY not configured'
    await saveResult(db, result)
    return result
  }

  let parsed: Record<string, any>
  try {
    // An org-level key (one not scoped to a workspace) must name a workspace on
    // every request or the API 400s. A workspace-scoped key needs nothing here.
    const workspace = (process.env.ANTHROPIC_WORKSPACE_ID ?? '').trim()
    const client = new Anthropic({
      apiKey: anthropicKey,
      ...(workspace ? { defaultHeaders: { 'anthropic-workspace-id': workspace } } : {}),
    })

    // Photos the client texted in — damage shots, police reports, insurance
    // cards. Fetched as base64 because the model needs the bytes, and a URL
    // that 404s would silently drop the evidence.
    const imageBlocks: any[] = []
    for (const img of images) {
      const fetched = await fetchImageAsBase64(img)
      if (!fetched) continue
      imageBlocks.push({
        type: 'image',
        source: { type: 'base64', media_type: fetched.mediaType, data: fetched.data },
      })
    }
    console.log(`[intake-fill] ${contactId}: ${ghlCalls.length} GHL calls, ${imageBlocks.length}/${images.length} images attached`)

    const system = buildSystemPrompt(
      describeConstraints(fieldDefs, Object.keys(INTAKE_FIELDS)),
      opts.subject ?? null,
    )
    const ask = (blocks: any[]) => client.messages.create({
      model:      'claude-opus-5',
      max_tokens: 8000,
      system,
      messages: [{ role: 'user', content: [...blocks, { type: 'text', text: context }] }],
    })

    /* The photos are evidence, not the case.

       A single image the API refuses — a mislabelled type, a corrupt file,
       something too large — used to fail the whole request, and the intake
       came back empty even though the call transcript on its own would have
       filled most of the form. The bytes are sniffed before they are sent
       now, so this should be rare; when it still happens the run drops the
       images and goes again on the text alone rather than losing everything.

       Only for errors that name the images. Anything else is a real failure
       and is raised, because retrying it would just fail twice and hide why. */
    let msg
    try {
      msg = await ask(imageBlocks)
    } catch (err: any) {
      const m = String(err?.message ?? '')
      const aboutImages = imageBlocks.length > 0 && /image|media.?type|base64/i.test(m)
      if (!aboutImages) throw err
      console.warn(`[intake-fill] ${contactId}: dropping ${imageBlocks.length} image(s) and retrying on text — ${m.slice(0, 160)}`)
      msg = await ask([])
      result.flags.push(`${imageBlocks.length} photo(s) could not be read — extracted from the call and texts only`)
    }

    // Opus 5 runs adaptive thinking by default, so content[0] is a thinking
    // block and content[0].text is undefined — which parsed as '' and threw
    // "Unexpected end of JSON input". Take the text block explicitly.
    const text = msg.content
      .filter((b: any) => b.type === 'text')
      .map((b: any) => b.text)
      .join('')
      .trim()
    if (!text) {
      throw new Error(
        `no text block in response (stop_reason=${msg.stop_reason}, ` +
        `blocks=${msg.content.map((b: any) => b.type).join(',')})`
      )
    }
    if (msg.stop_reason === 'max_tokens') {
      throw new Error('response hit max_tokens — JSON would be truncated')
    }
    const cleaned = extractJsonObject(text)
    if (!cleaned) {
      throw new Error(`no JSON object in response (${text.length} chars, starts: ${text.slice(0, 80)})`)
    }
    parsed = JSON.parse(cleaned)
  } catch (err: any) {
    result.error = `Claude extraction failed: ${err.message}`
    await saveResult(db, result)
    return result
  }

  // 4. Extract summary and flags
  result.summary = parsed._summary ?? ''
  result.flags = Array.isArray(parsed._flags) ? parsed._flags : []

  // 5. Merge logic
  //
  // OVERWRITE=true replaces existing GHL values with what was extracted. The
  // reviewer sees every field reasoned from the full evidence rather than a
  // mix of old and new. Set INTAKE_FILL_OVERWRITE=0 to go back to fill-blanks.
  //
  // FILL_EVERY_FIELD writes an explicit marker where the evidence genuinely
  // said nothing, so a blank field means "not yet processed" rather than
  // "nobody knows". It never invents a fact — the marker IS the absence.
  const OVERWRITE = opts.fresh || process.env.INTAKE_FILL_OVERWRITE !== '0'
  const FILL_EVERY_FIELD = process.env.INTAKE_FILL_EVERY !== '0'
  const NOT_FOUND = process.env.INTAKE_FILL_PLACEHOLDER ?? 'Not discussed — needs follow-up'

  const toWrite: Array<{ id: string; field_value: string }> = []
  const standardUpdates: Record<string, string> = {}

  // Handle DOB (standard GHL field, not custom)
  const dobExtracted = parsed.dateOfBirth ? String(parsed.dateOfBirth).trim() : ''
  if (dobExtracted && dobExtracted !== 'null' && (OVERWRITE || !existingDob)) {
    standardUpdates.dateOfBirth = dobExtracted
    result.extracted['Date of Birth'] = dobExtracted
    result.written['Date of Birth'] = dobExtracted
    if (existingDob && existingDob !== dobExtracted) {
      result.flags.push(`Date of Birth overwritten: "${existingDob}" -> "${dobExtracted}"`)
    }
  } else if (existingDob) {
    result.skipped['Date of Birth'] = existingDob
  }

  // Handle custom fields
  for (const fieldId of Object.keys(INTAKE_FIELDS)) {
    const extracted = parsed[fieldId]
    const label = INTAKE_FIELDS[fieldId].label
    const isEmpty =
      extracted === null ||
      extracted === undefined ||
      String(extracted).trim() === '' ||
      String(extracted).trim() === 'null'

    if (isEmpty) {
      result.extracted[label] = null
      // Nothing in the evidence. Mark the gap rather than leaving it blank,
      // but never overwrite a real value a human put there with a placeholder.
      const def = fieldDefs[fieldId]
      const constrained =
        !!def && (def.options.length > 0 || ['NUMERICAL', 'DATE'].includes(def.dataType))
      /* A field with a house style uses it. "Pending" on a licence plate
         reads as a status a paralegal can act on; the generic marker reads
         as an apology and was being edited out by hand every time. */
      const marker = FIELD_PLACEHOLDERS[fieldId] ?? NOT_FOUND
      if (FILL_EVERY_FIELD && !existing[fieldId] && !constrained) {
        // Only free-text fields can hold the marker; a RADIO or NUMERICAL
        // field would reject it and stay blank anyway.
        toWrite.push({ id: fieldId, field_value: marker })
        result.written[label] = marker
      } else if (FILL_EVERY_FIELD && !existing[fieldId] && constrained) {
        result.flags.push(`${label} left blank — no evidence, and the field only accepts ${def!.options.length ? def!.options.join(' / ') : def!.dataType.toLowerCase()}`)
      } else if (existing[fieldId] === NOT_FOUND && FIELD_PLACEHOLDERS[fieldId]) {
        /* The generic marker left on this field by an earlier run. It is not
           a human's answer and not worth keeping — every one of these was
           being rewritten by hand. */
        toWrite.push({ id: fieldId, field_value: marker })
        result.written[label] = marker
      } else if (existing[fieldId]) {
        result.skipped[label] = existing[fieldId]
      }
      continue
    }

    const rawValue = normaliseValue(fieldId, String(extracted).trim())
    result.extracted[label] = rawValue

    // Fit it to the field's type. Writing something GHL will reject would
    // report success while leaving the field blank.
    const coerced = coerceValue(fieldDefs[fieldId], rawValue)
    if (!coerced.ok) {
      result.flags.push(`${label} not written — ${coerced.reason}`)
      if (existing[fieldId]) result.skipped[label] = existing[fieldId]
      continue
    }
    const value = coerced.value!

    if (existing[fieldId] && !OVERWRITE) {
      result.skipped[label] = existing[fieldId]
    } else {
      toWrite.push({ id: fieldId, field_value: value })
      result.written[label] = value
      if (existing[fieldId] && existing[fieldId] !== value) {
        result.flags.push(`${label} overwritten: "${existing[fieldId].slice(0, 40)}" -> "${value.slice(0, 40)}"`)
      }
    }
  }

  /* A fresh run clears every intake field before writing.

     Overwriting alone is not enough: a field the new extraction found no
     evidence for is simply left out of the PUT, so a wrong value from an
     earlier run survives a "redo" untouched. Blanking first makes the redo
     mean what it says — what you see afterwards came from this run or is
     genuinely absent.

     Only the intake fields are cleared. Name, phone and email are not ours
     to wipe. */
  if (opts.fresh) {
    const written = new Set(toWrite.map(w => w.id))
    const blanks = Object.keys(INTAKE_FIELDS)
      .filter(id => !written.has(id))
      .map(id => ({ id, field_value: '' }))
    if (blanks.length) {
      try {
        await fetch(`${GHL_BASE}/contacts/${contactId}`, {
          method: 'PUT',
          headers: ghlHeaders('sendcase'),
          body: JSON.stringify({ customFields: blanks }),
        })
        result.flags.push(`Fresh run: cleared ${blanks.length} field(s) the re-read found no evidence for`)
      } catch (err: any) {
        result.flags.push(`Fresh run: could not clear old values — ${err.message}`)
      }
    }
  }

  // 6. Write to GHL — custom fields + standard fields in one PUT, NO tags
  const hasCustom = toWrite.length > 0
  const hasStandard = Object.keys(standardUpdates).length > 0

  if (hasCustom || hasStandard) {
    try {
      const body: any = {}
      if (hasCustom) body.customFields = toWrite
      if (hasStandard) Object.assign(body, standardUpdates)

      const writeRes = await fetch(`${GHL_BASE}/contacts/${contactId}`, {
        method: 'PUT',
        headers: ghlHeaders('sendcase'),
        body: JSON.stringify(body),
      })
      if (!writeRes.ok) {
        const errText = await writeRes.text()
        result.error = `GHL write failed (${writeRes.status}): ${errText}`
        console.error('[intake-fill] GHL write error', writeRes.status, errText)
      } else {
        console.log(`[intake-fill] Wrote ${toWrite.length} custom + ${Object.keys(standardUpdates).length} standard fields for ${contactId}`)
      }
    } catch (err: any) {
      result.error = `GHL write error: ${err.message}`
      console.error('[intake-fill] GHL write exception', err)
    }
  }

  // 7. Save result to Supabase for monitoring
  await saveResult(db, result)

  if (!result.error && Object.keys(result.written).length > 0) {
    await notifySlack(result)
  }

  return result
}


/** Ping Slack when a case's intake is filled and ready for review. */
async function notifySlack(result: IntakeFillResult): Promise<void> {
  const url = (process.env.SLACK_INTAKE_WEBHOOK ?? '').trim()
  if (!url) return
  const name = result.contactName || result.contactId
  try {
    await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: `Hi Karthik, I've completed the intake fields for ${name}` }),
    })
  } catch (err) {
    // A failed notification must never fail the fill.
    console.error('[intake-fill] Slack notify failed', err)
  }
}

// ── Persist result for the /sendcase monitoring page ────────────────────────

async function saveResult(db: ReturnType<typeof supabaseAdmin>, result: IntakeFillResult) {
  try {
    await db.from('intake_fill_jobs').upsert({
      contact_id:   result.contactId,
      contact_name: result.contactName,
      firm:         result.firm,
      status:       result.error ? 'error' : Object.keys(result.written).length > 0 ? 'completed' : 'no_data',
      fields_written:  result.written,
      fields_skipped:  result.skipped,
      fields_extracted: result.extracted,
      flags:        result.flags,
      summary:      result.summary,
      error:        result.error ?? null,
      completed_at: new Date().toISOString(),
    }, { onConflict: 'contact_id' })
  } catch (err) {
    console.error('[intake-fill] Failed to save result', err)
  }
}

/**
 * Inspect what intake-fill would actually read for a contact, without calling
 * Claude. Answers "is it seeing the dialer transcript AND the GHL one?"
 */
export async function previewIntakeEvidence(contactId: string) {
  const { contact, transcripts, messages, ghlCalls, images } = await gatherData(contactId)
  const { custom: existing, dob: existingDob } = getExistingValues(contact)
  const context = buildContext(
    contact, existing, existingDob, transcripts, messages, ghlCalls, images.length,
    process.env.INTAKE_FILL_OVERWRITE !== '0'
  )
  const name =
    contact?.contactName ??
    [contact?.firstName, contact?.lastName].filter(Boolean).join(' ') ??
    null

  return {
    contactId,
    contactName: name,
    sources: {
      dialerTranscripts: {
        count: transcripts.length,
        totalChars: transcripts.reduce((n: number, t: any) => n + (t.full_text?.length ?? 0), 0),
        dates: transcripts.map((t: any) => String(t.completed_at ?? '').slice(0, 10)),
      },
      dialerMessages: { count: messages.length },
      ghlCallTranscripts: {
        count: ghlCalls.length,
        totalChars: ghlCalls.reduce((n, c) => n + c.text.length, 0),
        dates: ghlCalls.map((c) => String(c.dateAdded ?? '').slice(0, 10)),
      },
      photos: { count: images.length, urls: images.map((i) => i.url) },
    },
    existingFieldCount: Object.keys(existing).length,
    contextChars: context.length,
    contextPreview: context.slice(0, 4000),
  }
}
