-- 게스트 전체 서비스 1회(Owner B)의 Rule 소비를 서버 원자 claim으로
-- 기록한다. 사진·특징·점수는 저장하지 않고 measurementId와 사진
-- 해시(SHA-256)만 owners 행에 남긴다. 같은 measurement의 AI
-- 업그레이드는 바인딩된 해시와 일치하는 사진만 허용한다.
-- 002와 적용 순서를 바꿔도, 어느 쪽을 재실행해도 최종 연결은 같다:
-- public=이 파일의 wrapper -> check_private.check_transition_guest002
-- (002 게스트 wrapper) -> check_private.check_transition(001 core).
-- 002보다 먼저 적용하면 core가 guest002 자리에 임시로 들어가고,
-- 이후 002 적용(또는 002 후 이 파일 재실행)으로 최종 연결이 된다.
-- 배포 전에는 002·003이 모두 적용돼 있어야 한다. 운영 적용은
-- Owner 승인 후 수동.
begin;
set local search_path = pg_catalog, check_private;
alter table owners add column if not exists guest_until timestamptz,
  add column if not exists trial_key text,
  add column if not exists rule_measurement_id text,
  add column if not exists rule_image_sha256 text,
  add column if not exists rule_vision_image_sha256 text;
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
    if kind='003' then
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
  if seen_002 = 1 then
    alter function check_private.check_transition_tmp_002(text,text,jsonb)
      rename to check_transition_guest002;
    alter function check_private.check_transition_tmp_core(text,text,jsonb)
      rename to check_transition;
  else
    -- 002 미적용: core를 guest002 자리에 둔다. 002 적용 시 core는
    -- check_transition으로, 002 wrapper는 guest002로 재배치된다.
    alter function check_private.check_transition_tmp_core(text,text,jsonb)
      rename to check_transition_guest002;
  end if;
end $$;
revoke all on function check_private.check_transition_guest002(text,text,jsonb) from public, anon, authenticated, service_role;
do $$
begin
  if to_regprocedure('check_private.check_transition(text,text,jsonb)') is not null then
    revoke all on function check_private.check_transition(text,text,jsonb)
      from public, anon, authenticated, service_role;
  end if;
end $$;

create function public.check_transition(p_principal text,p_op text,p jsonb) returns jsonb
language plpgsql security definer set search_path=pg_catalog,check_private as $$
declare
  o owners%rowtype;
  t timestamptz := clock_timestamp();
  result jsonb;
  mid text;
  img text;
  vis text;
begin
  if p_principal not like 'guest:%' then
    return check_private.check_transition_guest002(p_principal,p_op,p);
  end if;
  if p_principal !~ '^guest:[0-9a-f]{64}$' then raise exception 'STALE'; end if;

  if p_op='guest_rule_claim' then
    mid := p->>'measurementId';
    img := p->>'imageSha256';
    vis := p->>'visionImageSha256';
    if mid is null or length(mid) < 1 or length(mid) > 128 then raise exception 'CONFLICT'; end if;
    if (img is not null and img !~ '^[a-f0-9]{64}$')
      or (vis is not null and vis !~ '^[a-f0-9]{64}$') then raise exception 'CONFLICT'; end if;
    insert into owners(principal,guest_until) values(p_principal,t+interval '90 days')
      on conflict do nothing;
    -- owners 행 잠금이 Rule claim과 AI claim(issue/claim 경로의 동일
    -- 잠금)을 직렬화한다. 두 탭 동시 분석도 여기서 한쪽만 통과한다.
    select * into o from owners where principal=p_principal for update;
    if o.guest_until is null or o.guest_until<=t then raise exception 'STALE'; end if;
    if o.epoch is distinct from (p->>'epoch')::bigint then raise exception 'STALE'; end if;
    if o.trial_key is not null and o.trial_key is distinct from 'content:'||mid
      then raise exception 'TRIAL_USED'; end if;
    if o.rule_measurement_id is not null and o.rule_measurement_id is distinct from mid
      then raise exception 'TRIAL_USED'; end if;
    if o.rule_measurement_id is null then
      update owners set rule_measurement_id=mid,rule_image_sha256=img,
        rule_vision_image_sha256=vis,version=version+1 where principal=p_principal;
    elsif o.rule_image_sha256 is distinct from img
      or o.rule_vision_image_sha256 is distinct from vis then
      -- 같은 measurement 재claim은 같은 사진 해시일 때만 멱등하다.
      -- 응답 유실 재시도는 통과하고, 다른 사진으로의 재바인딩은 막는다.
      -- 해시 없이 기록된 구 claim에 뒤늦게 해시를 붙이는 것도 막는다.
      raise exception 'CONFLICT';
    end if;
    return jsonb_build_object('measurementId',mid,'epoch',o.epoch);
  end if;

  if p_op in ('issue','claim') then
    -- AI 경로도 Rule 소비와 같은 잠금 아래에서 대조한다. 같은
    -- measurement·같은 사진 해시의 AI 업그레이드만 허용한다.
    select * into o from owners where principal=p_principal for update;
    if found and o.rule_measurement_id is not null then
      mid := coalesce(p->>'measurementId', p#>>'{guard,measurementId}');
      if mid is null or o.rule_measurement_id is distinct from mid
        then raise exception 'TRIAL_USED'; end if;
      if p_op='issue' then
        if o.rule_image_sha256 is null
          or o.rule_image_sha256 is distinct from (p#>>'{evaluation,imageSha256}')
          or o.rule_vision_image_sha256 is distinct from (p#>>'{evaluation,visionImageSha256}')
          then raise exception 'TRIAL_USED'; end if;
      else
        -- guard.imageHash는 실제 전송된 사진의 해시다(vision 축소본이
        -- 있으면 그 해시, 없으면 채점 사진 해시).
        if o.rule_image_sha256 is null
          or coalesce(o.rule_vision_image_sha256,o.rule_image_sha256)
            is distinct from (p#>>'{guard,imageHash}')
          then raise exception 'TRIAL_USED'; end if;
      end if;
    end if;
    return check_private.check_transition_guest002(p_principal,p_op,p);
  end if;

  result := check_private.check_transition_guest002(p_principal,p_op,p);
  if p_op='guest_status' and result is not null then
    select rule_measurement_id,rule_image_sha256,rule_vision_image_sha256
      into mid,img,vis from owners where principal=p_principal;
    result := result || jsonb_build_object('ruleMeasurementId',mid,
      'ruleImageSha256',img,'ruleVisionImageSha256',vis);
  end if;
  -- guest_withdraw/guest_release는 rule_measurement_id와 해시를 지우지
  -- 않는다. 철회·실패 반환이 전체 1회 이용권을 되살리면 안 된다.
  return result;
end $$;
revoke all on function public.check_transition(text,text,jsonb) from public, anon, authenticated;
grant execute on function public.check_transition(text,text,jsonb) to service_role;
notify pgrst, 'reload schema';
commit;
