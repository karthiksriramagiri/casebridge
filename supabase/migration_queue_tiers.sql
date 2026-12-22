-- The tier rebuild, 2026-12-20.
--
-- Ranking stopped being a property of the pipeline stage and became a
-- property of the lead: how long ago it arrived, and how long ago the
-- accident was. Arrival was already on the row as lead_created_at; the
-- accident was not, and reading it from GHL at serve time would make
-- ordering depend on a network call. So it is stored.
--
-- The value is the GHL field "When did this accident happen?"
-- (YKk0RFckpkrdvYTVVNkg), normalised to one of two bands by
-- app/dialer/_lib/queue-rules.ts. Text rather than an enum because the
-- source is a free-typed radio whose stored values already disagree with
-- its own option list, and a new spelling must not break a sweep.

alter table public.dialer_attempts
  add column if not exists accident_band text;

comment on column public.dialer_attempts.accident_band is
  'past_30_days | past_12_months — from GHL "When did this accident happen?". Decides order within tier 2.';

-- Tier 2 is read as "every pending row for today, in priority order", and
-- that read happens on every buffer fill for every rep.
create index if not exists dialer_attempts_plan_priority_idx
  on public.dialer_attempts (plan_date, status, priority desc, lead_created_at desc);

-- The day is no longer carved into named blocks; queue-rules computes slots
-- from the tier. The column is left in place for one deploy so a rollback
-- has somewhere to write, and dropped in the next migration.
--   alter table public.dialer_attempts drop column block;
