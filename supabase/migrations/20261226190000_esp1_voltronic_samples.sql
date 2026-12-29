-- Independent telemetry source; not a canonical provider and not used by automations.
create table public.esp1_voltronic_samples (
  device_id text not null check (device_id ~ '^[a-f0-9]{12}$'),
  sample_id text not null check (sample_id ~ '^[a-f0-9]{16}$'),
  sampled_at timestamptz,
  received_at timestamptz not null default now(),
  uptime_ms bigint not null check (uptime_ms between 0 and 4294967295),
  firmware_version text not null,
  frames jsonb not null,
  decoded jsonb not null,
  primary key (device_id, sample_id)
);
create index esp1_voltronic_sample_time on public.esp1_voltronic_samples (device_id, sampled_at desc);
alter table public.esp1_voltronic_samples enable row level security;
revoke all on public.esp1_voltronic_samples from public, anon, authenticated;
grant select, insert on public.esp1_voltronic_samples to anon, service_role;
create policy esp1_ingest_read on public.esp1_voltronic_samples for select to anon using ((select private.request_is_misolar()));
create policy esp1_ingest_write on public.esp1_voltronic_samples for insert to anon with check ((select private.request_is_misolar()));
