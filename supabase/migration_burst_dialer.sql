-- Burst dialing, 2026-12-20.
--
-- Several leads are dialled at once and the first HUMAN is bridged to the
-- rep. Racing on the carrier's "answered" instead would bridge a voicemail
-- 87% of the time — that is the measured carrier-answer rate here against
-- an 11.5% human rate — and cancel the other legs, including the human. So
-- the race is decided by answering-machine detection, and these tables hold
-- the state that race needs.

create table if not exists public.dialer_bursts (
  id              uuid primary key default gen_random_uuid(),
  rep_identity    text not null,
  conference_name text not null,
  plan_date       date not null,
  leg_count       integer not null default 0,

  -- The claim. One UPDATE ... WHERE winner_call_sid IS NULL decides which
  -- leg gets the rep; everybody else reads a non-null value and knows they
  -- lost. Postgres serialises it, so two humans answering in the same
  -- millisecond cannot both win.
  winner_call_sid text,
  winner_at       timestamptz,

  -- How many humans answered. Anything above one is an overflow: a real
  -- person picked up and the rep was already taken.
  human_count     integer not null default 0,

  status          text not null default 'dialing',   -- dialing | connected | done
  created_at      timestamptz not null default now(),
  ended_at        timestamptz
);

create index if not exists dialer_bursts_rep_idx
  on public.dialer_bursts (rep_identity, created_at desc);

create table if not exists public.dialer_burst_legs (
  id            uuid primary key default gen_random_uuid(),
  burst_id      uuid not null references public.dialer_bursts(id) on delete cascade,
  call_sid      text unique,
  attempt_id    uuid,
  contact_id    text,
  contact_name  text,
  phone         text,
  firm          text,

  -- Twilio's verdict, verbatim: human | machine_start | machine_end_beep |
  -- machine_end_silence | machine_end_other | fax | unknown.
  answered_by   text,

  -- pending | bridged | overflow | machine | no_answer | canceled
  -- `overflow` is the one that matters: a human nobody could take.
  outcome       text not null default 'pending',
  created_at    timestamptz not null default now(),
  resolved_at   timestamptz
);

create index if not exists dialer_burst_legs_burst_idx
  on public.dialer_burst_legs (burst_id);

comment on table public.dialer_bursts is
  'One parallel dial. winner_call_sid is claimed atomically by the first AMD-confirmed human.';
comment on column public.dialer_burst_legs.outcome is
  'overflow = a human answered with no rep free. These are the abandoned calls the 3% TSR cap counts.';
