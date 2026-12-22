-- Emily's nudge log, 2026-12-21.
--
-- One row per message she sends, for two reasons. The first is a cooldown:
-- a rep who steps away for an hour would otherwise be tagged twelve times,
-- which is how a monitor becomes noise and then becomes muted. The second
-- is that "how often is Emily actually right" is a question somebody will
-- ask within a week, and it can only be answered if the nudges are kept.

create table if not exists public.dialer_floor_nudges (
  id           uuid primary key default gen_random_uuid(),
  rep_name     text not null,
  slack_user_id text,
  -- What was true when she sent it, in her own words. Kept verbatim so a
  -- disputed nudge can be read back rather than reconstructed.
  reason       text not null,
  idle_minutes integer,
  sent_at      timestamptz not null default now(),
  -- Set when the rep replies in the thread, so the signal is not only
  -- "she spoke" but "it mattered".
  replied_at   timestamptz,
  slack_ts     text
);

create index if not exists dialer_floor_nudges_rep_idx
  on public.dialer_floor_nudges (rep_name, sent_at desc);

comment on table public.dialer_floor_nudges is
  'Every nudge Emily sends. Drives the per-rep cooldown and is the record for judging whether she is accurate.';

-- Reminders a rep asks Emily for, 2026-12-21.
--
-- "@Emily remind me at 3 to call John back." The parse happens once, when
-- the rep asks, and the result is stored as a plain timestamp — so firing
-- it later is a WHERE clause rather than another model call, and a
-- reminder already accepted cannot be re-interpreted differently.
create table if not exists public.dialer_reminders (
  id            uuid primary key default gen_random_uuid(),
  -- Slack user id, because the reminder is delivered by tagging them and
  -- a rep may not map cleanly to a profile row.
  slack_user_id text not null,
  rep_name      text,
  -- What they asked for, in their words, and what Emily understood it to
  -- mean. Both kept: a reminder that fires at the wrong time is only
  -- debuggable if the original text is still there.
  raw_text      text not null,
  task          text not null,
  due_at        timestamptz not null,
  channel_id    text,
  thread_ts     text,
  status        text not null default 'pending',  -- pending | sent | cancelled
  created_at    timestamptz not null default now(),
  sent_at       timestamptz
);

create index if not exists dialer_reminders_due_idx
  on public.dialer_reminders (status, due_at);

comment on table public.dialer_reminders is
  'Reminders reps ask Emily for. Parsed once at creation; firing is a plain due_at comparison.';
