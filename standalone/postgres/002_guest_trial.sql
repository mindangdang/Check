-- 001 적용 후 실행. 기존 RPC의 평가 검증, 비용 예약, 완료 처리를 같은 트랜잭션에서 재사용한다.
-- 003과 적용 순서를 바꿔도, 어느 쪽을 재실행해도 최종 연결은 같다:
-- public=003 wrapper(있을 때) -> check_private.check_transition_guest002
-- (이 파일의 게스트 wrapper) -> check_private.check_transition(001 core).
-- 함수 본문의 표지 문자열로 현재 배치를 분류해 재배치한다. core가
-- 없거나 중복이면 전체 트랜잭션을 중단한다(fail-closed).
begin;
set local search_path = pg_catalog, check_private;
alter table owners add column if not exists guest_until timestamptz,
  add column if not exists trial_key text;
create index if not exists guest_expiry on owners(guest_until) where guest_until is not null;
do $$
declare
  slot record;
  kind text;
  seen_core int := 0;
  seen_002 int := 0;
  seen_003 int := 0;
begin
  if exists (select 1 from pg_proc pr join pg_namespace n on n.oid=pr.pronamespace
      where n.nspname in ('public','check_private')
        and pr.proname like 'check_transition_tmp_%') then
    raise exception 'check_transition tmp function exists';
  end if;
  for slot in
    select s.schema_name, s.func_name,
      pg_get_functiondef(to_regprocedure(
        s.schema_name || '.' || s.func_name || '(text,text,jsonb)')) as def
    from (values ('public','check_transition'),
      ('check_private','check_transition'),
      ('check_private','check_transition_guest002'))
      as s(schema_name, func_name)
    where to_regprocedure(
      s.schema_name || '.' || s.func_name || '(text,text,jsonb)') is not null
  loop
    kind := case
      when slot.def like '%guest_rule_claim%' then '003'
      when slot.def like '%guest_context%' then '002'
      else 'core' end;
    if kind='core' then seen_core := seen_core + 1;
    elsif kind='002' then seen_002 := seen_002 + 1;
    else seen_003 := seen_003 + 1; end if;
    if kind='002' then
      -- 이 파일이 새 본문으로 다시 만든다.
      execute format('drop function %I.%I(text,text,jsonb)',
        slot.schema_name, slot.func_name);
    else
      execute format('alter function %I.%I(text,text,jsonb) rename to %I',
        slot.schema_name, slot.func_name, 'check_transition_tmp_' || kind);
      execute format('alter function %I.%I(text,text,jsonb) set schema check_private',
        slot.schema_name, 'check_transition_tmp_' || kind);
    end if;
  end loop;
  if seen_core <> 1 or seen_002 > 1 or seen_003 > 1 then
    raise exception 'unexpected check_transition layout core=% 002=% 003=%',
      seen_core, seen_002, seen_003;
  end if;
  if seen_003 = 1 then
    alter function check_private.check_transition_tmp_003(text,text,jsonb)
      rename to check_transition;
    alter function check_private.check_transition(text,text,jsonb)
      set schema public;
  end if;
  alter function check_private.check_transition_tmp_core(text,text,jsonb)
    rename to check_transition;
end $$;
revoke all on function check_private.check_transition(text,text,jsonb) from public, anon, authenticated, service_role;

create function check_private.check_transition_guest002(p_principal text,p_op text,p jsonb) returns jsonb
language plpgsql security definer set search_path=pg_catalog,check_private as $$
declare
  o owners%rowtype;
  r requests%rowtype;
  a previews%rowtype;
  t timestamptz := clock_timestamp();
  result jsonb;
begin
  if p_principal not like 'guest:%' then
    return check_private.check_transition(p_principal,p_op,p);
  end if;
  if p_principal !~ '^guest:[0-9a-f]{64}$' then raise exception 'STALE'; end if;
  if p_op='guest_context' then
    insert into owners(principal,guest_until) values(p_principal,t+interval '90 days')
      on conflict do nothing;
  end if;
  select * into o from owners where principal=p_principal for update;
  if not found and p_op='guest_status' then
    return jsonb_build_object('state','available','epoch',0);
  end if;
  if o.guest_until is null or o.guest_until<=t then raise exception 'STALE'; end if;
  if p_op in ('guest_context','guest_status') then
    delete from previews where principal=p_principal and expires_at<=t;
    update requests set guard=guard-'imageHash'-'payloadHash'-'ticket'-'attempt'-'ipHash'
      where principal=p_principal and started_at<t-interval '15 minutes' and guard ? 'imageHash';
    update requests set state='uncertain' where principal=p_principal and state='running'
      and started_at<=t-interval '90 seconds';
    if p_op='guest_context' then
      return jsonb_build_object('version',o.version,'epoch',o.epoch);
    end if;
    select * into r from requests where principal=p_principal and key=o.trial_key;
    if o.consent and r.epoch=o.epoch and r.state='completed' then
      select * into a from previews where principal=p_principal and epoch=o.epoch
        and measurement=r.guard->>'measurementId' and expires_at>t;
    end if;
    return jsonb_build_object('epoch',o.epoch,'measurementId',r.guard->>'measurementId',
      'state',case when o.trial_key is null then 'available' else coalesce(r.state,'cancelled') end,
      'settled',a.settled,'expiresAt',(extract(epoch from a.expires_at)*1000)::bigint);
  end if;
  if p_op='guest_release' then
    -- 늦게 도착하는 claim은 version 검사로 차단한다. 다른 요청의 예약은 건드리지 않는다.
    if o.epoch=(p->>'epoch')::bigint then
      delete from requests where principal=p_principal and key=p->>'key'
        and guard->>'attempt'=p->>'attempt' and state='running';
      if found then
        update owners set trial_key=null,consent=false,version=version+1 where principal=p_principal;
      elsif o.trial_key is null and o.version=(p->>'version')::bigint then
        update owners set version=version+1 where principal=p_principal;
      end if;
    end if;
    return null;
  end if;
  if p_op='guest_withdraw' then
    update owners set epoch=epoch+1,version=version+1,consent=false where principal=p_principal;
    delete from previews where principal=p_principal;
    update requests set state='cancelled', guard=guard-'imageHash'-'payloadHash'-'ticket'-'attempt'
      where principal=p_principal;
    return null;
  end if;
  if p_op='records' then
    -- 공통 평가기가 읽는 기준선·프로필·기록은 항상 비어 있다.
    if exists(select 1 from jsonb_array_elements(p->'operations') q where q->>'mode' is distinct from 'select')
      then raise exception 'CONFLICT'; end if;
    return check_private.check_transition(p_principal,p_op,p);
  end if;
  if p_op='issue' then
    if p->>'revision' is not null then raise exception 'CONFLICT'; end if;
    if o.trial_key is not null and o.trial_key is distinct from 'content:'||(p->>'measurementId')
      then raise exception 'TRIAL_USED'; end if;
    if o.trial_key is null and o.version=(p->>'version')::bigint and o.epoch=(p->>'epoch')::bigint then
      delete from previews where principal=p_principal and measurement<>p->>'measurementId';
    end if;
  elsif p_op='claim' then
    if o.trial_key is not null then
      if o.trial_key is distinct from p->>'key' then raise exception 'TRIAL_USED'; end if;
      select * into r from requests where principal=p_principal and key=o.trial_key;
      if r.digest is distinct from p->>'digest' then raise exception 'CONFLICT'; end if;
      if r.state='running' then raise exception 'RUNNING'; end if;
      if r.state='uncertain' then raise exception 'UNCERTAIN'; end if;
      raise exception 'FAILED';
    end if;
    if p#>>'{guard,revision}' is not null or p#>>'{guard,measurementId}' is null
      or p#>>'{guard,ipHash}' is null or p#>>'{guard,attempt}' is null then raise exception 'CONFLICT'; end if;
    -- 001의 budget 잠금 안에서 IP 검사와 실행권 획득도 직렬화한다.
    perform 1 from budget where id=1 for update;
    if (select count(*) from requests where started_at>=clock_timestamp()-interval '1 minute'
        and guard->>'ipHash'=p#>>'{guard,ipHash}') >= (p->>'ipLimit')::int then
      raise exception 'RATE_LIMIT';
    end if;
    result := check_private.check_transition(p_principal,p_op,p);
    update owners set trial_key=p->>'key' where principal=p_principal;
    -- 만료 후 실행권에는 결과나 이미지 해시를 남기지 않는다.
    update requests set guard=guard-'imageHash'-'payloadHash'-'ticket'-'attempt'-'ipHash'
      where claim in (select claim from requests where principal like 'guest:%' and started_at<t-interval '15 minutes'
        and guard ? 'imageHash' limit 100 for update skip locked);
    -- 비용 집계에 남아 있는 요청은 001의 보존 정책을 따른다.
    delete from owners where principal in (
      select g.principal from owners g where g.guest_until<=t
        and not exists(select 1 from requests where principal=g.principal)
        and not exists(select 1 from previews where principal=g.principal)
      limit 100 for update skip locked);
    return result;
  elsif p_op not in ('preview','finish') then
    raise exception 'CONFLICT';
  end if;
  return check_private.check_transition(p_principal,p_op,p);
end $$;
revoke all on function check_private.check_transition_guest002(text,text,jsonb) from public, anon, authenticated, service_role;
do $$
begin
  -- 003 wrapper가 없으면 게스트 wrapper가 public 진입점이다.
  if not exists (select 1 from pg_proc pr join pg_namespace n on n.oid=pr.pronamespace
      where n.nspname='public' and pr.proname='check_transition') then
    alter function check_private.check_transition_guest002(text,text,jsonb)
      set schema public;
    alter function public.check_transition_guest002(text,text,jsonb)
      rename to check_transition;
  end if;
end $$;
revoke all on function public.check_transition(text,text,jsonb) from public, anon, authenticated;
grant execute on function public.check_transition(text,text,jsonb) to service_role;
notify pgrst, 'reload schema';
commit;
