import { NextRequest, NextResponse } from 'next/server'
import { createClient } from '@supabase/supabase-js'
import { resolveFirmKey } from '@/app/dialer/_lib/firm-key'

const GHL_BASE = 'https://services.leadconnectorhq.com'
const DOCUSEAL_API = 'https://api.docuseal.com'
const DOCUSEAL_TOKEN = 'zvu1bLa36Qt21BMw7e3RS7ELUxEmQGTVmii5TCcSzJb'

function supabaseAdmin() {
  return createClient(process.env.NEXT_PUBLIC_SUPABASE_URL!, process.env.SUPABASE_SERVICE_ROLE_KEY!)
}

/* The disposition tag each firm's agreement puts on the contact.

   This was `firmKey === 'fears' ? 'fl - d' : 'lhp - d'` — two outcomes for
   seven firms, so a Bernard Law or Jacoby & Meyers agreement tagged the
   contact as Larry H. Parker's. That is wrong on the contact and wrong
   downstream: the SMS bot only messages a contact whose tags all belong to
   one firm, so a foreign "- d" tag silenced the drip on someone it had no
   business touching.

   Spellings are the ones that exist in GHL, not derived from the firm key —
   Ed Bernstein's agreement tags "ebl - d" while the firm key is `eb`, and
   Bernard Law is `bl` where the firm list calls it BLG.

   A firm with no entry is not tagged at all. Tagging it with somebody
   else's code is worse than leaving the tag to a human. */
const DISPOSITION_TAGS: Record<string, string> = {
  lhp:     'lhp - d',
  lhp_s:   'lhp - d',   // the same firm, in Spanish
  jm:      'jm - d',
  fears:   'fl - d',
  bernard: 'bl - d',
  eb:      'ebl - d',
  dkl:     'dkl - d',
}

// Template IDs per firm
const TEMPLATE_IDS: Record<string, number> = {
  lhp:       3788644, // Larry H. Parker Contingency Agreement
  lhp_s:     3810063, // Larry H. Parker Contingency Agreement - Spanish
  jm:        5422865, // Jacoby & Meyers Agreement
  cowen:     5496003, // Cowen Law Agreement
  bernard:   5622399, // Bernard Law Agreement
  eb:        4070689, // Ed Bernstein Law Onboarding Document
  dkl:       7208313, // DK Law Onboarding Agreement
}

/* Fears Law has no entry. Template 4119907 was listed here and DocuSeal no
   longer holds it, so every Fears send got a 502 from their API and the
   dialer showed "Failed to send DocuSeal — check console". The firm is
   archived in the firm list and not being advertised for; it is better off
   out of the chooser than offering a button that cannot work. */

/* DocuSeal takes E.164 and nothing else.

   It answers anything else with 422 "phone should start with +<country code>
   and contain only digits", which this route turned into a 502 and the
   dialer showed as "Failed to send DocuSeal — check console". The guard here
   was `phone.replace(/\D/g, '').length >= 10`, which counts digits without
   looking at their shape, so "5625059803" and "(562) 505-9803" — both of
   which GHL stores — passed it and were rejected downstream.

   Ten digits are North American and get +1. Eleven beginning with 1 are the
   same number already carrying its country code. Anything else returns empty
   rather than a guess, so the submission goes out with no phone instead of
   one DocuSeal will refuse. */
function toE164(raw: unknown): string {
  const s = String(raw ?? '').trim()
  if (!s) return ''
  const digits = s.replace(/\D/g, '')
  if (s.startsWith('+')) return digits.length >= 10 ? `+${digits}` : ''
  if (digits.length === 10) return `+1${digits}`
  if (digits.length === 11 && digits.startsWith('1')) return `+${digits}`
  return ''
}

function ghlHeaders() {
  const key = (process.env.GHL_API_KEY ?? '').trim()
  return {
    Authorization: `Bearer ${key}`,
    Version: '2021-07-28',
    'Content-Type': 'application/json',
  }
}

// POST /api/dialer/docuseal/send
// Creates a DocuSeal submission directly via their API, then tags the GHL contact
export async function POST(req: NextRequest) {
  const {
    contactId,
    fullName,
    phone,
    email,
    dateOfAccident,
    dateOfBirth,
    cityOfAccident,
    firm,
    existingTags,
    passengers,
    skipTag,
    templateId: explicitTemplateId,
    templateName,
    sentBy,
  } = await req.json()

  if (!fullName) {
    return NextResponse.json({ error: 'fullName is required' }, { status: 400 })
  }

  // Resolve template: explicit templateId takes priority, then firm-based lookup
  let templateId = explicitTemplateId ? Number(explicitTemplateId) : null
  let firmKey = ''

  if (firm) firmKey = resolveFirmKey(firm)

  if (!templateId && firmKey) {
    templateId = TEMPLATE_IDS[firmKey] ?? null
  }

  if (!templateId) {
    /* Named, because "templateId or firm is required" sent people looking at
       the request when the answer is that this firm has no agreement set up. */
    return NextResponse.json(
      { error: firmKey
          ? `No DocuSeal template is set up for "${firmKey}". Add it to TEMPLATE_IDS.`
          : 'Pick a firm before sending.' },
      { status: 400 },
    )
  }

  // Format YYYY-MM-DD → MM/DD/YY
  function fmtDate(d: string): string {
    if (!d) return ''
    const [y, m, day] = d.split('-')
    return `${m}/${day}/${y}`
  }

  // 1. Create DocuSeal submission via API
  const now = new Date()
  const todayFmt = `${String(now.getMonth() + 1).padStart(2, '0')}/${String(now.getDate()).padStart(2, '0')}/${now.getFullYear()}`
  const smsPhone = toE164(phone)
  const submissionBody = {
    template_id: templateId,
    send_email: !!email,
    send_sms: !!smsPhone,
    submitters: [
      {
        role: 'First Party',
        email: email || undefined,
        phone: smsPhone || undefined,
        name: fullName,
        values: {
          'Full Name':        fullName,
          'Date of Accident': fmtDate(dateOfAccident),
          'Date of Birth':    fmtDate(dateOfBirth),
          'City of Accident': cityOfAccident || '',
          "Today's Date":     todayFmt,
        },
      },
    ],
  }

  console.log('[docuseal] Creating submission', { templateId, firmKey, fullName, email, phone })

  let submissionId: number | null = null
  try {
    const dsRes = await fetch(`${DOCUSEAL_API}/submissions`, {
      method: 'POST',
      headers: {
        'X-Auth-Token': DOCUSEAL_TOKEN,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(submissionBody),
    })

    const dsData = await dsRes.json()

    if (!dsRes.ok) {
      console.error('[docuseal] API error', dsRes.status, dsData)
      /* DocuSeal says exactly what it objected to; carrying that message out
         is the difference between a rep knowing the phone number is wrong
         and a rep being told to check a console they cannot see. */
      const why = dsData?.error || dsData?.message || `DocuSeal ${dsRes.status}`
      return NextResponse.json({ error: why, detail: dsData }, { status: 502 })
    }

    // Response is an array of submitters
    submissionId = dsData?.[0]?.submission_id ?? dsData?.id ?? null
    console.log('[docuseal] Submission created', { submissionId, submitters: dsData })
  } catch (err) {
    console.error('[docuseal] API error', err)
    return NextResponse.json({ error: 'DocuSeal request failed' }, { status: 502 })
  }

  // 2. Create submissions for each passenger
  const passengerIds: number[] = []
  if (passengers?.length) {
    for (const p of passengers) {
      if (!p.name) continue
      const pPhone = toE164(p.phone)
      const pBody = {
        template_id: templateId,
        send_email: false,
        send_sms: !!pPhone,
        submitters: [
          {
            role: 'First Party',
            phone: pPhone || undefined,
            name: p.name,
            values: {
              'Full Name':        p.name,
              'Date of Accident': fmtDate(p.dateOfAccident || dateOfAccident),
              'Date of Birth':    fmtDate(p.dob || ''),
              'City of Accident': p.cityOfAccident || cityOfAccident || '',
              "Today's Date":     todayFmt,
            },
          },
        ],
      }
      try {
        const pRes = await fetch(`${DOCUSEAL_API}/submissions`, {
          method: 'POST',
          headers: { 'X-Auth-Token': DOCUSEAL_TOKEN, 'Content-Type': 'application/json' },
          body: JSON.stringify(pBody),
        })
        const pData = await pRes.json()
        if (pRes.ok) {
          const pid = pData?.[0]?.submission_id ?? pData?.id ?? null
          if (pid) passengerIds.push(pid)
          console.log('[docuseal] Passenger submission created', { name: p.name, submissionId: pid })
        } else {
          console.error('[docuseal] Passenger submission failed', p.name, pRes.status, pData)
        }
      } catch (err) {
        console.error('[docuseal] Passenger submission error', p.name, err)
      }
    }
  }

  // 3. Tag the GHL contact with its own firm's disposition tag
  //    (skipped for passenger-only submissions, and for a firm with no tag)
  let tag: string | null = null
  let tags: string[] = existingTags ?? []
  if (!skipTag) {
    tag = DISPOSITION_TAGS[firmKey] ?? null
    if (!tag) {
      console.error(`[docuseal] no disposition tag mapped for firm "${firmKey}" — contact left untagged`)
    }
  }
  if (!skipTag && tag) {
    tags = Array.from(new Set([...(existingTags ?? []), tag]))

    try {
      const tagRes = await fetch(`${GHL_BASE}/contacts/${contactId}`, {
        method: 'PUT',
        headers: ghlHeaders(),
        body: JSON.stringify({ tags }),
      })

      if (!tagRes.ok) {
        const text = await tagRes.text()
        console.error('[docuseal] GHL tag error', tagRes.status, text)
      }
    } catch (err) {
      console.error('[docuseal] GHL tag error', err)
    }
  }

  // 4. Store submission record in DB
  try {
    const db = supabaseAdmin()
    await db.from('dialer_docuseal_submissions').insert({
      submission_id:   submissionId,
      template_id:     templateId,
      template_name:   templateName ?? null,
      contact_id:      contactId ?? null,
      contact_name:    fullName,
      phone:           phone ?? null,
      email:           email ?? null,
      firm:            firm ?? null,
      date_of_loss:    dateOfAccident ?? null,
      date_of_birth:   dateOfBirth ?? null,
      city_of_accident: cityOfAccident ?? null,
      passenger_count: passengerIds.length,
      sent_by:         sentBy ?? null,
    })
  } catch (err) {
    console.error('[docuseal] DB insert error (non-fatal):', err)
  }

  return NextResponse.json({ ok: true, submissionId, passengerIds, tag, tags })
}
