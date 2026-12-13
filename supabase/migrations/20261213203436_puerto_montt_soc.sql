-- Registro independiente de estimaciones y calibraciones de Puerto Montt.
create table if not exists public.puerto_montt_soc (
  revision bigint primary key check (revision > 0),
  recorded_at timestamptz not null default now(),
  sampled_at timestamptz,
  kind text not null check (kind in ('sample', 'settings', 'manual')),
  actor text,
  state jsonb,
  settings jsonb not null,
  algorithm_version text not null
);
create index if not exists puerto_montt_soc_sample_time_idx
  on public.puerto_montt_soc (sampled_at) where kind = 'sample';
alter table public.puerto_montt_soc enable row level security;
revoke all on public.puerto_montt_soc from public, anon, authenticated;
grant select, insert on public.puerto_montt_soc to anon, service_role;
create policy puerto_montt_soc_read on public.puerto_montt_soc for select to anon
  using ((select private.request_is_misolar()));
create policy puerto_montt_soc_append on public.puerto_montt_soc for insert to anon
  with check ((select private.request_is_misolar()));

create function public.misolar_soc_buckets(p_from timestamptz, p_to timestamptz, p_resolution text)
returns table(bucket_at timestamptz, soc numeric, samples bigint)
language sql stable security invoker set search_path = '' as $$
  select case when p_resolution='day' then
    date_trunc('day', sampled_at at time zone 'America/Santiago') at time zone 'America/Santiago'
    when p_resolution='minute' then date_trunc('minute', sampled_at)
    else date_trunc('hour', sampled_at) end as bucket_at,
    avg((state->>'soc')::numeric), count(state->>'soc')
  from public.puerto_montt_soc
  where kind='sample' and sampled_at >= p_from and sampled_at < p_to
    and p_to > p_from and p_to-p_from <= interval '733 days'
  group by 1 order by 1;
$$;
revoke all on function public.misolar_soc_buckets(timestamptz,timestamptz,text) from public, authenticated;
grant execute on function public.misolar_soc_buckets(timestamptz,timestamptz,text) to anon, service_role;
