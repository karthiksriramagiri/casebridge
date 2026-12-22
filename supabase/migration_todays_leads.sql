-- Today's Leads: a dedicated set of caller IDs for the fresh-lead tab.
--
-- The tab calls leads within hours of them arriving, which is a different
-- kind of traffic from the main queue: short bursts to numbers that have
-- never been dialled before. Keeping those on their own numbers means the
-- main pool's answer rate and carrier reputation are not mixed in with it,
-- and either side can be judged on its own.
--
-- Dedication runs both ways. A number listed here is used ONLY by the pool
-- it names, and the main queue stops using it the moment it appears.

create table if not exists dialer_number_pools (
  phone_number text primary key,
  pool         text not null,
  created_at   timestamptz not null default now()
);

create index if not exists dialer_number_pools_pool_idx on dialer_number_pools (pool);

comment on table  dialer_number_pools is 'Caller IDs reserved to one named pool; excluded from general rotation.';
comment on column dialer_number_pools.pool is 'Pool key, e.g. todays-leads.';

-- Assign numbers to the tab by inserting them, e.g.:
--   insert into dialer_number_pools (phone_number, pool)
--   values ('+12135551234', 'todays-leads')
--   on conflict (phone_number) do update set pool = excluded.pool;
