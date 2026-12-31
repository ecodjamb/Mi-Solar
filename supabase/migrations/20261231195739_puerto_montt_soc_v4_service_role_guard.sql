-- Resolve private helper only for non-service callers, as in existing ESP1 RPC.
create or replace function public.misolar_pm_soc_mark_dirty(p_at timestamptz,p_margin interval)
returns void language plpgsql security invoker set search_path='' as $$
begin
  if current_user <> 'service_role' then
    if not coalesce(private.request_is_misolar(),false) then raise insufficient_privilege; end if;
  end if;
  update public.pm_soc_v4_control set
    dirty_from=greatest(started_at,least(coalesce(dirty_from,p_at-p_margin),p_at-p_margin)),
    dirty_generation=dirty_generation+1
  where id=1 and p_at>=started_at-p_margin
    and p_at-p_margin<=greatest(to_timestamp((state->>'at')::double precision/1000),date_trunc('minute',now()-interval '15 seconds','UTC'));
end $$;

create or replace function public.misolar_pm_soc_isolar(p_point jsonb)
returns boolean language plpgsql security invoker set search_path='' as $$
declare stamp timestamptz;
begin
  if current_user <> 'service_role' then
    if not coalesce(private.request_is_misolar(),false) then raise insufficient_privilege; end if;
  end if;
  if not coalesce(public.misolar_pm_soc_valid_point(p_point),false) then return public.misolar_pm_soc_due(); end if;
  stamp:=to_timestamp((p_point->>0)::double precision/1000);
  if stamp>now()+interval '3 seconds' then return public.misolar_pm_soc_due(); end if;
  insert into public.pm_soc_v4_isolar(at,point) values(stamp,p_point)
  on conflict(at) do update set point=excluded.point where pm_soc_v4_isolar.point is distinct from excluded.point;
  if found then perform public.misolar_pm_soc_mark_dirty(stamp,interval '10 minutes'); end if;
  return public.misolar_pm_soc_due();
end $$;

create or replace function public.misolar_pm_soc_work()
returns jsonb language plpgsql security invoker set search_path='' as $$
declare ctl public.pm_soc_v4_control%rowtype; base jsonb; finish timestamptz; begin_at timestamptz;
  esp jsonb; solar jsonb;
begin
  if current_user <> 'service_role' then
    if not coalesce(private.request_is_misolar(),false) then raise insufficient_privilege; end if;
  end if;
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

create or replace function public.misolar_pm_soc_commit(p_revision bigint,p_generation bigint,p_states jsonb,p_summary jsonb)
returns boolean language plpgsql security invoker set search_path='' as $$
declare ctl public.pm_soc_v4_control%rowtype; ending jsonb; ending_at timestamptz; prior_at timestamptz;
  next_dirty timestamptz; projection jsonb;
begin
  if current_user <> 'service_role' then
    if not coalesce(private.request_is_misolar(),false) then raise insufficient_privilege; end if;
  end if;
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
notify pgrst, 'reload schema';
