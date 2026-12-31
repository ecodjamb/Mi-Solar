-- Puerto Montt only: immutable raw telemetry archive remains intact, and
-- the useful-energy ledger is independently recoverable and replayable.
alter table public.esp1_minute_archive add column if not exists soc_points jsonb not null default '[]'::jsonb;

create table public.pm_soc_v4_checkpoints (
  at timestamptz primary key,
  state jsonb not null
);
create table public.pm_soc_v4_control (
  id smallint primary key check(id=1),
  revision bigint not null default 0,
  started_at timestamptz not null,
  state jsonb not null,
  public_summary jsonb not null default '{}'::jsonb,
  dirty_from timestamptz,
  dirty_generation bigint not null default 0,
  updated_at timestamptz not null default now()
);
create table public.pm_soc_v4_isolar (
  at timestamptz primary key,
  point jsonb not null
);
alter table public.pm_soc_v4_checkpoints enable row level security;
alter table public.pm_soc_v4_control enable row level security;
alter table public.pm_soc_v4_isolar enable row level security;
revoke all on public.pm_soc_v4_checkpoints,public.pm_soc_v4_control,public.pm_soc_v4_isolar from public,anon,authenticated;
grant select,insert,update on public.pm_soc_v4_checkpoints,public.pm_soc_v4_control,public.pm_soc_v4_isolar to anon,service_role;
create policy pm_soc_checkpoint_private on public.pm_soc_v4_checkpoints for all to anon
  using ((select private.request_is_misolar())) with check ((select private.request_is_misolar()));
create policy pm_soc_control_private on public.pm_soc_v4_control for all to anon
  using ((select private.request_is_misolar())) with check ((select private.request_is_misolar()));
create policy pm_soc_isolar_private on public.pm_soc_v4_isolar for all to anon
  using ((select private.request_is_misolar())) with check ((select private.request_is_misolar()));

-- Seed from the existing calibrated Wh balance, never from a generic 100%.
-- If both sources currently confirm full float, use the fresher ESP clock
-- only when the intervening archive contains no significant discharge.
do $$
declare prior record; live record; base jsonb; gross numeric; start_at timestamptz;
  anchor_at timestamptz; profile jsonb; local_day text; v numeric; p numeric;
begin
  select * into strict prior from public.puerto_montt_soc order by revision desc limit 1;
  gross := (prior.state#>>'{energyComparison,cycle,remainingWh}')::numeric;
  anchor_at := (prior.state#>>'{synchronization,at}')::timestamptz;
  start_at := to_timestamp((prior.state->>'time')::double precision/1000);
  if gross is null or gross not between 0 and 11520 or anchor_at is null or
     prior.state#>>'{synchronization,evidence}' is distinct from 'float-tail' then
    raise exception 'No valid existing Puerto Montt Wh calibration; refusing to reseed SOC';
  end if;
  v := (prior.state->>'voltage')::numeric;
  p := (prior.state->>'power')::numeric;
  select * into live from public.esp1_live_latest where installation='puerto-montt';
  if gross=11520 and prior.state#>>'{cycle,phase}' in ('float-confirmed','synchronized') and
     live.sampled_at between now()-interval '30 seconds' and now()+interval '3 seconds' and
     live.sampled_at>=start_at and start_at>now()-interval '10 minutes' and
     (live.realtime->>'batteryVoltage')::numeric between 27.35 and 27.45 and
     (live.realtime->>'batteryChargingPower')::numeric=0 and (live.realtime->>'batteryDischargingPower')::numeric=0 and
     not exists(select 1 from public.esp1_minute_archive where installation='puerto-montt'
       and minute_at>=date_trunc('minute',start_at,'UTC') and
       (coalesce((metrics#>>'{batteryDischargingPower,max}')::numeric,9999)>27.5 or
        coalesce((metrics#>>'{batteryVoltage,min}')::numeric,0)<27.3))
  then start_at:=live.sampled_at; v:=27.4; p:=0;
  end if;
  select coalesce(jsonb_object_agg(period, w),'{}'::jsonb) into profile from (
    select case when extract(hour from to_timestamp((x->>0)::double precision/1000) at time zone 'America/Santiago')>=20
         or extract(hour from to_timestamp((x->>0)::double precision/1000) at time zone 'America/Santiago')<8 then 'night' else 'day' end as period,
      sum((x->>1)::numeric)/nullif(sum((x->>2)::numeric),0) as w
    from jsonb_array_elements(coalesce(prior.state#>'{energyComparison,dischargeProfile}','[]'::jsonb)) x group by 1
  ) q;
  local_day:=to_char(start_at at time zone 'America/Santiago','YYYY-MM-DD');
  base:=jsonb_build_object(
    'at',extract(epoch from start_at)*1000,'grossWh',gross,'anchorAt',extract(epoch from anchor_at)*1000,
    'lastObservedAt',extract(epoch from start_at)*1000,'voltage',v,'power',p,
    'source','isolar','floatMs',case when gross=11520 and p=0 then 600000 else 0 end,
    'discharged',gross<11520,'chargedAfterDischargeWh',0,
    'syncCount',coalesce((prior.state->>'synchronizationCount')::integer,0),
    'profile',profile,'lastDischargeAt',prior.state#>'{energyComparison,lastDischarge,time}',
    'lastDischargeW',prior.state#>'{energyComparison,lastDischarge,watts}',
    'inWh',coalesce((prior.state#>>'{energyComparison,cycle,enteredWh}')::numeric,0),
    'outWh',coalesce((prior.state#>>'{energyComparison,cycle,deliveredWh}')::numeric,0),
    'estimatedWh',coalesce((prior.state#>>'{energyComparison,cycle,gapEstimatedWh}')::numeric,0),
    'espMs',0,'isoMs',0,'gapMs',coalesce((prior.state#>>'{energyComparison,cycle,missingMinutes}')::numeric,0)*60000,
    'day',local_day,'todayInWh',coalesce((prior.state->>'todayInWh')::numeric,0),
    'todayOutWh',coalesce((prior.state->>'todayOutWh')::numeric,0),'todayEstimatedWh',0,
    'totalInWh',coalesce((prior.state#>>'{accounting,inWh}')::numeric,0),
    'totalOutWh',coalesce((prior.state#>>'{accounting,outWh}')::numeric,0));
  insert into public.pm_soc_v4_control(id,started_at,state) values(1,start_at,base);
  insert into public.pm_soc_v4_checkpoints(at,state) values(start_at,base);
  if live.sampled_at=start_at and v=27.4 and p=0 then
    update public.esp1_minute_archive set soc_points=jsonb_build_array(jsonb_build_array(
      extract(epoch from start_at)*1000,v,0,0,live.realtime->'pvInputPower1',
      live.realtime->'acOutputActivePowerTotal',live.realtime->'gridVoltage',null))
      where installation='puerto-montt' and minute_at=date_trunc('minute',start_at,'UTC');
  end if;
  if prior.state->>'currentSource'='measured' and prior.state->>'current' is not null and prior.state->>'voltage' is not null then
    insert into public.pm_soc_v4_isolar(at,point) values(
      to_timestamp((prior.state->>'time')::double precision/1000),
      jsonb_build_array((prior.state->>'time')::numeric,(prior.state->>'voltage')::numeric,
        greatest(0,(prior.state->>'current')::numeric),greatest(0,-(prior.state->>'current')::numeric),
        prior.state->'pv',prior.state->'load',null,prior.state->'stage'));
  end if;
end $$;

-- Strict input validation is repeated on the database side. Missing fields
-- are not cast to zero; the whole battery sample is excluded.
create function public.misolar_pm_soc_valid_point(p jsonb)
returns boolean language sql immutable security invoker set search_path='' as $$
 select case when jsonb_typeof(p)='array' and jsonb_typeof(p->0)='number' and
    jsonb_typeof(p->1)='number' and jsonb_typeof(p->2)='number' and jsonb_typeof(p->3)='number'
 then (p->>0)::numeric between 1700000000000 and 4102444800000 and
      (p->>1)::numeric between 18 and 33 and (p->>2)::numeric between 0 and 130 and
      (p->>3)::numeric between 0 and 400 and not ((p->>2)::numeric>0 and (p->>3)::numeric>0)
 else false end
$$;

create function public.misolar_pm_soc_mark_dirty(p_at timestamptz,p_margin interval)
returns void language plpgsql security invoker set search_path='' as $$
begin
  if current_user <> 'service_role' and not coalesce(private.request_is_misolar(),false) then raise insufficient_privilege; end if;
  update public.pm_soc_v4_control set
    dirty_from=greatest(started_at,least(coalesce(dirty_from,p_at-p_margin),p_at-p_margin)),
    dirty_generation=dirty_generation+1
  where id=1 and p_at>=started_at-p_margin
    and p_at-p_margin<=greatest(to_timestamp((state->>'at')::double precision/1000),date_trunc('minute',now()-interval '15 seconds','UTC'));
end $$;

create function public.misolar_pm_soc_due()
returns boolean language sql stable security invoker set search_path='' as $$
  select coalesce((select dirty_from is not null or
      date_trunc('minute',now()-interval '15 seconds','UTC')>to_timestamp((state->>'at')::double precision/1000)
    from public.pm_soc_v4_control where id=1),false)
$$;

create function public.misolar_pm_soc_isolar(p_point jsonb)
returns boolean language plpgsql security invoker set search_path='' as $$
declare stamp timestamptz;
begin
  if current_user <> 'service_role' and not coalesce(private.request_is_misolar(),false) then raise insufficient_privilege; end if;
  if not coalesce(public.misolar_pm_soc_valid_point(p_point),false) then return public.misolar_pm_soc_due(); end if;
  stamp:=to_timestamp((p_point->>0)::double precision/1000);
  if stamp>now()+interval '3 seconds' then return public.misolar_pm_soc_due(); end if;
  insert into public.pm_soc_v4_isolar(at,point) values(stamp,p_point)
  on conflict(at) do update set point=excluded.point where pm_soc_v4_isolar.point is distinct from excluded.point;
  if found then perform public.misolar_pm_soc_mark_dirty(stamp,interval '10 minutes'); end if;
  return public.misolar_pm_soc_due();
end $$;

-- Capture coherent iSolar data even during a backend rollout or an ESP outage.
-- The trigger is deliberately best-effort: it never blocks existing telemetry.
create function public.misolar_pm_soc_capture_isolar()
returns trigger language plpgsql security invoker set search_path='' as $$
declare c jsonb; b jsonb; point jsonb; charge numeric; discharge numeric;
begin
  if new.site_id<>3 or new.provider<>'isolar' or new.sample_type<>'realtime' then return new; end if;
  c:=new.canonical; b:=c->'battery';
  if coalesce(c#>>'{time,timestamp_valid}','true')='false' or c#>>'{quality,energy_balance,status}'='inconsistent'
    or coalesce(c#>>'{quality,battery_conflict}','false')='true' then return new; end if;
  if jsonb_typeof(b->'charge_current')='number' and jsonb_typeof(b->'discharge_current')='number' then
    charge:=(b->>'charge_current')::numeric; discharge:=(b->>'discharge_current')::numeric;
  elsif jsonb_typeof(b->'current')='number' and not coalesce(c#>'{quality,derived}' ? 'battery.current_when_missing',false) then
    charge:=greatest(0,-(b->>'current')::numeric);discharge:=greatest(0,(b->>'current')::numeric);
  else return new; end if;
  point:=jsonb_build_array(extract(epoch from new.sampled_at)*1000,b->'voltage',charge,discharge,
    c#>'{pv,total_power}',c#>'{load,active_power}',c#>'{grid,voltage}',c#>'{inverter,charger_stage}');
  if public.misolar_pm_soc_valid_point(point) and new.sampled_at<=now()+interval '3 seconds' then
    insert into public.pm_soc_v4_isolar(at,point) values(new.sampled_at,point)
      on conflict(at) do update set point=excluded.point where pm_soc_v4_isolar.point is distinct from excluded.point;
    if found then
      -- Existing provider upsert may run as its owning role. RLS and grants
      -- still apply; this path has no public arbitrary write privileges.
      update public.pm_soc_v4_control set
        dirty_from=greatest(started_at,least(coalesce(dirty_from,new.sampled_at-interval '10 minutes'),new.sampled_at-interval '10 minutes')),
        dirty_generation=dirty_generation+1
      where id=1 and new.sampled_at>=started_at-interval '10 minutes'
        and new.sampled_at-interval '10 minutes'<=greatest(to_timestamp((state->>'at')::double precision/1000),date_trunc('minute',now()-interval '15 seconds','UTC'));
    end if;
  end if;
  return new;
exception when others then
  raise warning 'Puerto Montt SOC input capture failed: %',sqlstate; return new;
end $$;
create trigger pm_soc_v4_isolar_capture after insert or update of canonical on public.telemetry_samples
  for each row execute function public.misolar_pm_soc_capture_isolar();

-- Work is read-only, commit uses cross-instance CAS, and dirty_generation
-- preserves a delayed packet arriving while the calculation is running.
create function public.misolar_pm_soc_work()
returns jsonb language plpgsql security invoker set search_path='' as $$
declare ctl public.pm_soc_v4_control%rowtype; base jsonb; finish timestamptz; begin_at timestamptz;
  esp jsonb; solar jsonb;
begin
  if current_user <> 'service_role' and not coalesce(private.request_is_misolar(),false) then raise insufficient_privilege; end if;
  select * into ctl from public.pm_soc_v4_control where id=1;
  if not found then return null; end if;
  finish:=date_trunc('minute',now()-interval '15 seconds','UTC');
  if ctl.dirty_from is null then base:=ctl.state;
  else select state into base from public.pm_soc_v4_checkpoints where at<=ctl.dirty_from order by at desc limit 1; end if;
  if base is null then return null; end if;
  begin_at:=to_timestamp((base->>'at')::double precision/1000);
  finish:=least(finish,date_trunc('minute',begin_at+interval '6 hours','UTC'));
  if finish<=begin_at then return null; end if;
  select coalesce(jsonb_agg(point),'[]'::jsonb) into esp from public.esp1_minute_archive a
    cross join lateral jsonb_array_elements(a.soc_points) point
    where a.installation='puerto-montt' and a.minute_at between date_trunc('minute',begin_at-interval '15 seconds','UTC') and date_trunc('minute',finish+interval '15 seconds','UTC')
      and (point->>0)::numeric between extract(epoch from begin_at-interval '15 seconds')*1000 and extract(epoch from finish+interval '15 seconds')*1000;
  select coalesce(jsonb_agg(point),'[]'::jsonb) into solar from public.pm_soc_v4_isolar
    where at between begin_at-interval '10 minutes' and finish+interval '10 minutes';
  return jsonb_build_object('revision',ctl.revision,'generation',ctl.dirty_generation,'base',base,
    'target',extract(epoch from finish)*1000,'esp',esp,'isolar',solar);
end $$;

create function public.misolar_pm_soc_commit(p_revision bigint,p_generation bigint,p_states jsonb,p_summary jsonb)
returns boolean language plpgsql security invoker set search_path='' as $$
declare ctl public.pm_soc_v4_control%rowtype; ending jsonb; ending_at timestamptz; prior_at timestamptz;
  next_dirty timestamptz; projection jsonb;
begin
  if current_user <> 'service_role' and not coalesce(private.request_is_misolar(),false) then raise insufficient_privilege; end if;
  select * into strict ctl from public.pm_soc_v4_control where id=1 for update;
  if ctl.revision<>p_revision then return false; end if;
  if jsonb_typeof(p_states)<>'array' or jsonb_array_length(p_states) not between 1 and 361 then raise invalid_parameter_value; end if;
  ending:=p_states->-1; ending_at:=to_timestamp((ending->>'at')::double precision/1000);
  prior_at:=to_timestamp((ctl.state->>'at')::double precision/1000);
  if ending_at>now() or ending_at<ctl.started_at then raise invalid_parameter_value; end if;
  insert into public.pm_soc_v4_checkpoints(at,state)
    select to_timestamp((x->>'at')::double precision/1000),x from jsonb_array_elements(p_states) x
    where (x->>'grossWh')::numeric between 0 and 11520
    on conflict(at) do update set state=excluded.state;
  -- During a long historical repair, don't jump the displayed clock backwards.
  next_dirty:=case when ending_at<prior_at then ending_at else null end;
  if ctl.dirty_generation<>p_generation then
    next_dirty:=least(next_dirty,ctl.dirty_from);
  end if;
  if ending_at>=prior_at then
    select coalesce(jsonb_object_agg(key,value),'{}'::jsonb) into projection from jsonb_each(p_summary)
      where key in ('batteryCapacity','batterySoc','batterySocCalculated','batteryDisplaySoc','batteryDisplaySocMethod','batterySocVersion','batterySocScale',
        'batteryDisplayEnergyAvailableWh','batteryDisplayEnergyRemainingWh','batteryDisplayEnergyIncomplete',
        'batteryDisplayGapEstimatedWh','batteryDisplayGapProvisional','batteryFloatBaseAt','batterySocWarning','batterySocColor',
        'batterySocLastUpdate','batteryDataStale','batterySocSource','batterySocConfidence','batterySocPendingCalibration',
        'batteryAvailableWh','batteryUsableCapacityWh','batteryTodayChargeWh','batteryTodayDischargeWh');
    update public.pm_soc_v4_control set state=ending,public_summary=projection,
       revision=revision+1,dirty_from=next_dirty,updated_at=now() where id=1;
    update public.esp1_live_latest set realtime=realtime||projection where installation='puerto-montt';
  else
    update public.pm_soc_v4_control set revision=revision+1,dirty_from=next_dirty,updated_at=now() where id=1;
  end if;
  return true;
end $$;

-- Consistent scale in new and older history: existing rows remain untouched.
create function public.misolar_pm_soc_v4_buckets(p_from timestamptz,p_to timestamptz,p_resolution text)
returns table(bucket_at timestamptz,soc numeric,samples bigint)
language sql stable security invoker set search_path='' as $$
  with readings as (
    select at, greatest(0,least(100,((state->>'grossWh')::numeric-2304)/9216*100)) as percent
      from public.pm_soc_v4_checkpoints where at>=p_from and at<p_to
    union all
    select sampled_at, greatest(0,least(100,((state#>>'{energyComparison,cycle,remainingWh}')::numeric-2304)/9216*100))
      from public.puerto_montt_soc where kind='sample' and sampled_at>=p_from and sampled_at<p_to
      and sampled_at<(select started_at from public.pm_soc_v4_control where id=1)
      and state#>>'{energyComparison,cycle,remainingWh}' is not null
  )
  select case when p_resolution='day' then date_trunc('day',at at time zone 'America/Santiago') at time zone 'America/Santiago'
    when p_resolution='minute' then date_trunc('minute',at) else date_trunc('hour',at) end,avg(percent),count(percent)
  from readings where p_to>p_from and p_to-p_from<=interval '733 days' group by 1 order by 1
$$;

revoke all on function public.misolar_pm_soc_valid_point(jsonb),
 public.misolar_pm_soc_mark_dirty(timestamptz,interval), public.misolar_pm_soc_due(),
 public.misolar_pm_soc_isolar(jsonb), public.misolar_pm_soc_capture_isolar(),
 public.misolar_pm_soc_work(),public.misolar_pm_soc_commit(bigint,bigint,jsonb,jsonb),
 public.misolar_pm_soc_v4_buckets(timestamptz,timestamptz,text) from public,anon,authenticated;
grant execute on function public.misolar_pm_soc_valid_point(jsonb),
 public.misolar_pm_soc_mark_dirty(timestamptz,interval), public.misolar_pm_soc_due(),
 public.misolar_pm_soc_isolar(jsonb), public.misolar_pm_soc_work(),
 public.misolar_pm_soc_commit(bigint,bigint,jsonb,jsonb),
 public.misolar_pm_soc_v4_buckets(timestamptz,timestamptz,text) to anon,service_role;

create or replace function public.misolar_record_esp1_minute(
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
  soc_point jsonb;
  soc_v numeric;
  soc_charge numeric;
  soc_discharge numeric;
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
    return jsonb_build_object('ok',true,'duplicate',true,'archived',true,'socDue',p_installation='puerto-montt' and public.misolar_pm_soc_due());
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
  if p_installation='puerto-montt' and jsonb_typeof(p_realtime->'batteryVoltage')='number'
    and jsonb_typeof(p_realtime->'batteryChargingPower')='number' and jsonb_typeof(p_realtime->'batteryDischargingPower')='number' then
    soc_v:=(p_realtime->>'batteryVoltage')::numeric;
    if soc_v between 18 and 33 then
      soc_charge:=coalesce(case when jsonb_typeof(p_realtime->'batteryChargeCurrent')='number' then (p_realtime->>'batteryChargeCurrent')::numeric end,(p_realtime->>'batteryChargingPower')::numeric/soc_v);
      soc_discharge:=coalesce(case when jsonb_typeof(p_realtime->'batteryDischargeCurrent')='number' then (p_realtime->>'batteryDischargeCurrent')::numeric end,(p_realtime->>'batteryDischargingPower')::numeric/soc_v);
      soc_point:=jsonb_build_array(extract(epoch from p_sampled_at)*1000,soc_v,soc_charge,soc_discharge,
        p_realtime->'pvInputPower1',p_realtime->'acOutputActivePowerTotal',p_realtime->'gridVoltage',null);
      if public.misolar_pm_soc_valid_point(soc_point) and p_sampled_at<=now()+interval '3 seconds' then
        prior.soc_points:=prior.soc_points||jsonb_build_array(soc_point);
        perform public.misolar_pm_soc_mark_dirty(p_sampled_at,interval '15 seconds');
      end if;
    end if;
  end if;
  update public.esp1_minute_archive set
    samples=prior.samples+1,seen_ids=array_append(prior.seen_ids,p_sample_id),
    first_sample_at=least(prior.first_sample_at,p_sampled_at),last_sample_at=greatest(prior.last_sample_at,p_sampled_at),
    metrics=prior.metrics,soc_points=prior.soc_points
    where installation=p_installation and minute_at=bucket;

  -- A delayed replay updates its original minute but never replaces live
  -- with stale data or with a sample implausibly ahead of this server.
  if p_sampled_at between now()-interval '25 seconds' and now()+interval '3 seconds' then
    if p_installation='puerto-montt' then
      snapshot:=snapshot||coalesce((select public_summary from public.pm_soc_v4_control where id=1),'{}'::jsonb);
    end if;
    insert into public.esp1_live_latest(installation,sampled_at,realtime) values(p_installation,p_sampled_at,snapshot)
    on conflict (installation) do update set sampled_at=excluded.sampled_at,realtime=excluded.realtime
      where excluded.sampled_at>esp1_live_latest.sampled_at;
  end if;
  return jsonb_build_object('ok',true,'duplicate',false,'archived',true,'socDue',p_installation='puerto-montt' and public.misolar_pm_soc_due());
end;
$$;
revoke all on function public.misolar_record_esp1_minute(text,timestamptz,text,jsonb) from public,anon,authenticated;
grant execute on function public.misolar_record_esp1_minute(text,timestamptz,text,jsonb) to anon,service_role;

notify pgrst, 'reload schema';
