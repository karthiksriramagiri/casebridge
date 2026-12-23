-- Manual open, 2026-12-22.
--
-- Burst dialling used to auto-bridge the first AMD-confirmed human and hang
-- up every other leg before the rep ever saw them. The rep now sees all 5
-- lanes live and decides which one to open — so a leg that AMD confirms as
-- human needs to wait on hold instead of being bridged immediately, and it
-- needs its own "when did this one answer" clock, independent of
-- resolved_at (which gets overwritten the moment the leg moves to its next
-- state and would make the hold-timeout math retroactively wrong).

alter table public.dialer_burst_legs
  add column if not exists answered_at timestamptz;

comment on column public.dialer_burst_legs.outcome is
  'pending (ringing) | answered (human, on hold, waiting for the rep to open it) | '
  'bridged (rep opened it) | overflow (answered but nobody opened it in time, or a '
  'second human while another was already open) | machine | no_answer | canceled | removed.';
