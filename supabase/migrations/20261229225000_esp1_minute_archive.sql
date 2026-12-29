-- Keep existing raw history intact. New telemetry retains only the latest
-- public snapshot and one private aggregate per site and UTC minute.
create table public.esp1_live_latest (
  installation text primary key check (installation in ('arrayan','puerto-montt')),
  sampled_at timestamptz not null,
  realtime jsonb not null
);
create table public.esp1_minute_archive (
  installation text not null check (installation in ('arrayan','puerto-montt')),
  minute_at timestamptz not null,
  samples integer not null default 0 check (samples between 0 and 60),
  first_sample_at timestamptz,
  last_sample_at timestamptz,
  metrics jsonb not null default '{}'::jsonb,
  seen_ids text[] not null default '{}'::text[],
  primary key (installation, minute_at)
);
alter table public.esp1_live_latest enable row level security;
alter table public.esp1_minute_archive enable row level security;
revoke all on public.esp1_live_latest, public.esp1_minute_archive from public, anon, authenticated;
grant select, insert, update on public.esp1_live_latest, public.esp1_minute_archive to anon, service_role;
grant select on public.esp1_live_latest to authenticated;
create policy esp1_live_read on public.esp1_live_latest for select to anon
  using ((select private.request_is_misolar()) or sampled_at > now()-interval '30 seconds');
create policy esp1_live_read_authenticated on public.esp1_live_latest for select to authenticated
  using (sampled_at > now()-interval '30 seconds');
create policy esp1_live_insert on public.esp1_live_latest for insert to anon
  with check ((select private.request_is_misolar()));
create policy esp1_live_update on public.esp1_live_latest for update to anon
  using ((select private.request_is_misolar())) with check ((select private.request_is_misolar()));
create policy esp1_minute_read on public.esp1_minute_archive for select to anon
  using ((select private.request_is_misolar()));
create policy esp1_minute_insert on public.esp1_minute_archive for insert to anon
  with check ((select private.request_is_misolar()));
create policy esp1_minute_update on public.esp1_minute_archive for update to anon
  using ((select private.request_is_misolar())) with check ((select private.request_is_misolar()));

create function public.misolar_record_esp1_minute(
  p_installation text, p_sampled_at timestamptz, p_sample_id text, p_realtime jsonb
) returns jsonb
language plpgsql security invoker set search_path = '' as $$
declare
  bucket timestamptz;
  prior public.esp1_minute_archive%rowtype;
  snapshot jsonb;
  metric_name text;
  metric_value jsonb;
  previous jsonb;
  reading numeric;
  n integer;
begin
  if current_user <> 'service_role' then
    if not coalesce(private.request_is_misolar(), false) then raise insufficient_privilege; end if;
  end if;
  if p_installation is null or p_installation not in ('arrayan','puerto-montt') or
     p_sample_id is null or p_sample_id !~ '^[a-f0-9]{12}:[a-f0-9]{16}$' or
     p_sampled_at is null or p_sampled_at>now()+interval '5 minutes' or
     jsonb_typeof(p_realtime) is distinct from 'object' then
    raise invalid_parameter_value;
  end if;
  bucket := date_trunc('minute',p_sampled_at,'UTC');
  select coalesce(jsonb_object_agg(key,value),'{}'::jsonb) into snapshot
    from jsonb_each(p_realtime)
    where key in ('acOutputActivePowerTotal','acOutputApparentPowerTotal','acOutputVoltage','acOutputFrequency',
      'pvInputPower1','pvInputPower2','pvInputVoltage1','pvInputVoltage2','pvInputCurrent1','pvInputCurrent2',
      'batteryVoltage','batteryCapacity','batteryChargingPower','batteryDischargingPower',
      'gridVoltage','gridFrequency','inverterTemperature','workMode');
  if p_installation='puerto-montt' then snapshot:=snapshot-'batteryCapacity'; end if;
  snapshot:=snapshot||jsonb_build_object('telemetrySource','esp1','currentTime',p_sampled_at);

  insert into public.esp1_minute_archive(installation,minute_at) values(p_installation,bucket) on conflict do nothing;
  select * into strict prior from public.esp1_minute_archive
    where installation=p_installation and minute_at=bucket for update;
  if p_sample_id=any(prior.seen_ids) then
    return jsonb_build_object('ok',true,'duplicate',true,'archived',true);
  end if;
  if prior.samples>=60 then raise invalid_parameter_value; end if;
  for metric_name,metric_value in select key,value from jsonb_each(snapshot)
    where jsonb_typeof(value)='number'
  loop
    reading:=metric_value::numeric;
    previous:=prior.metrics->metric_name;
    n:=coalesce((previous->>'n')::integer,0);
    prior.metrics:=jsonb_set(prior.metrics,array[metric_name],jsonb_build_object(
      'n',n+1,'sum',coalesce((previous->>'sum')::numeric,0)+reading,
      'avg',round((coalesce((previous->>'sum')::numeric,0)+reading)/(n+1),3),
      'min',least((previous->>'min')::numeric,reading),'max',greatest((previous->>'max')::numeric,reading)));
  end loop;
  update public.esp1_minute_archive set
    samples=prior.samples+1,seen_ids=array_append(prior.seen_ids,p_sample_id),
    first_sample_at=least(prior.first_sample_at,p_sampled_at),last_sample_at=greatest(prior.last_sample_at,p_sampled_at),
    metrics=prior.metrics
    where installation=p_installation and minute_at=bucket;

  -- A delayed replay updates its original minute but never replaces live
  -- with stale data or with a sample implausibly ahead of this server.
  if p_sampled_at between now()-interval '25 seconds' and now()+interval '3 seconds' then
    insert into public.esp1_live_latest(installation,sampled_at,realtime) values(p_installation,p_sampled_at,snapshot)
    on conflict (installation) do update set sampled_at=excluded.sampled_at,realtime=excluded.realtime
      where excluded.sampled_at>esp1_live_latest.sampled_at;
  end if;
  return jsonb_build_object('ok',true,'duplicate',false,'archived',true);
end;
$$;
revoke all on function public.misolar_record_esp1_minute(text,timestamptz,text,jsonb) from public,anon,authenticated;
grant execute on function public.misolar_record_esp1_minute(text,timestamptz,text,jsonb) to anon,service_role;
