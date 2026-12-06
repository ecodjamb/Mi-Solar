-- Reuse the existing authorized family RPC and its transactional attachment handling.
alter table public.expense_movements add column if not exists idempotency_key text;
create unique index if not exists expense_movements_actor_account_request_uidx
  on public.expense_movements(created_by, account_id, idempotency_key)
  where idempotency_key is not null;

do $migration$
declare
  definition text := pg_get_functiondef('private.misolar_family_backend(text,jsonb)'::regprocedure);
  old_branch text := $old$    when 'movement_create' then
      insert into public.expense_movements(account_id,movement_date,detail,income_minor,expense_minor,currency,status,created_by,movement_type,depositor_user_id,recipient_user_id,merchant_name)
      values((p_payload->>'account_id')::bigint,(p_payload->>'movement_date')::date,p_payload->>'detail',(p_payload->>'income_minor')::bigint,(p_payload->>'expense_minor')::bigint,p_payload->>'currency','pending',(p_payload->>'created_by')::uuid,p_payload->>'movement_type',(p_payload->>'depositor_user_id')::uuid,(p_payload->>'recipient_user_id')::uuid,nullif(p_payload->>'merchant_name',''))
      returning id into v_id; v_entity:='expense_movement';v_entity_id:=v_id::text;
      select to_jsonb(m) into v_result from public.expense_movements m where id=v_id;
$old$;
  new_branch text := $new$    when 'movement_create' then
      if coalesce(p_payload->>'idempotency_key','') !~ '^[a-zA-Z0-9:_-]{16,160}$' then
        raise exception 'llave de idempotencia inválida' using errcode='22023';
      end if;
      insert into public.expense_movements(
        account_id,movement_date,detail,income_minor,expense_minor,currency,status,
        created_by,movement_type,depositor_user_id,recipient_user_id,merchant_name,idempotency_key
      ) values (
        (p_payload->>'account_id')::bigint,(p_payload->>'movement_date')::date,p_payload->>'detail',
        (p_payload->>'income_minor')::bigint,(p_payload->>'expense_minor')::bigint,p_payload->>'currency','approved',
        (p_payload->>'created_by')::uuid,p_payload->>'movement_type',(p_payload->>'depositor_user_id')::uuid,
        (p_payload->>'recipient_user_id')::uuid,nullif(p_payload->>'merchant_name',''),p_payload->>'idempotency_key'
      ) on conflict (created_by,account_id,idempotency_key) where idempotency_key is not null do nothing
      returning id into v_id;
      if v_id is null then
        select to_jsonb(m) into v_result from public.expense_movements m
        where m.created_by=(p_payload->>'created_by')::uuid
          and m.account_id=(p_payload->>'account_id')::bigint
          and m.idempotency_key=p_payload->>'idempotency_key';
        return jsonb_build_object('record',v_result,'duplicate',true);
      end if;
      v_entity:='expense_movement'; v_entity_id:=v_id::text;
      select to_jsonb(m) into v_result from public.expense_movements m where id=v_id;
$new$;
begin
  if strpos(definition, new_branch) > 0 then return; end if;
  if strpos(definition, old_branch) = 0 then
    raise exception 'Unexpected movement_create definition';
  end if;
  execute replace(definition, old_branch, new_branch);
end;
$migration$;
