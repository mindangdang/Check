-- 002 적용 후 실행. 게스트 전체 서비스 1회(Owner B)의 Rule 소비를
-- 서버 원자 claim으로 기록한다. 사진·특징·점수는 저장하지 않고
-- measurementId만 owners 행에 남긴다. 운영 적용은 Owner 승인 후 수동.
begin;
set local search_path = pg_catalog, check_private;
alter table owners add column if not exists rule_measurement_id text;
do $$
begin
  if exists (select 1 from pg_proc pr join pg_namespace n on n.oid=pr.pronamespace
      where n.nspname='public' and pr.proname='check_transition')
    and not exists (select 1 from pg_proc pr join pg_namespace n on n.oid=pr.pronamespace
      where n.nspname='check_private' and pr.proname='check_transition_guest002') then
    alter function public.check_transition(text,text,jsonb) rename to check_transition_guest002;
    alter function public.check_transition_guest002(text,text,jsonb) set schema check_private;
  end if;
end $$;
revoke all on function check_private.check_transition_guest002(text,text,jsonb) from public, anon, authenticated, service_role;

create or replace function public.check_transition(p_principal text,p_op text,p jsonb) returns jsonb
language plpgsql security definer set search_path=pg_catalog,check_private as $$
declare
  o owners%rowtype;
  t timestamptz := clock_timestamp();
  result jsonb;
  mid text;
begin
  if p_principal not like 'guest:%' then
    return check_private.check_transition_guest002(p_principal,p_op,p);
  end if;
  if p_principal !~ '^guest:[0-9a-f]{64}$' then raise exception 'STALE'; end if;

  if p_op='guest_rule_claim' then
    mid := p->>'measurementId';
    if mid is null or length(mid) < 1 or length(mid) > 128 then raise exception 'CONFLICT'; end if;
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
      update owners set rule_measurement_id=mid,version=version+1 where principal=p_principal;
    end if;
    return jsonb_build_object('measurementId',mid,'epoch',o.epoch);
  end if;

  if p_op in ('issue','claim') then
    -- AI 경로도 Rule 소비와 같은 잠금 아래에서 대조한다. 같은
    -- measurement의 AI 업그레이드만 허용하고 다른 측정은 차단한다.
    select * into o from owners where principal=p_principal for update;
    if found and o.rule_measurement_id is not null then
      mid := coalesce(p->>'measurementId', p#>>'{guard,measurementId}');
      if mid is null or o.rule_measurement_id is distinct from mid
        then raise exception 'TRIAL_USED'; end if;
    end if;
    return check_private.check_transition_guest002(p_principal,p_op,p);
  end if;

  result := check_private.check_transition_guest002(p_principal,p_op,p);
  if p_op='guest_status' and result is not null then
    select rule_measurement_id into mid from owners where principal=p_principal;
    result := result || jsonb_build_object('ruleMeasurementId',mid);
  end if;
  -- guest_withdraw/guest_release는 rule_measurement_id를 지우지 않는다.
  -- 철회·실패 반환이 전체 1회 이용권을 되살리면 안 된다.
  return result;
end $$;
revoke all on function public.check_transition(text,text,jsonb) from public, anon, authenticated;
grant execute on function public.check_transition(text,text,jsonb) to service_role;
notify pgrst, 'reload schema';
commit;
