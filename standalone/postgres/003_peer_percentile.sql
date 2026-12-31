-- 001, 002 적용 후 Owner 승인으로만 실행. 롤백은 003_peer_percentile_down.sql.
-- 미적용 환경에서는 check_peer RPC가 없어 비교만 비활성화되고 기본 분석은 동작한다.
begin;
set local search_path = check_private, pg_catalog;

-- 연령대는 서버가 확정해 저장하는 속성이다. 조회(get)는 클라이언트가 보낸
-- 연령대를 읽지 않고 이 행의 band만 쓴다. 철회·epoch 변경 뒤에도 행을
-- 남기는 이유는 재동의로 30일 변경 제한을 우회하지 못하게 하기 위해서다.
-- consent=false인 동안에는 통계 포함과 조회가 모두 막힌다.
create table peer_preferences (
  principal text primary key references owners on delete cascade,
  band text not null check (band in ('18-19','20-24','25-29','30-34','35-39','40+')),
  epoch bigint not null,
  consent boolean not null default false,
  granted_at timestamptz,
  -- 최초 확정 또는 마지막 변경 시각. 같은 연령대 재동의·철회로는 갱신하지 않는다.
  band_confirmed_at timestamptz not null default statement_timestamp(),
  -- 이 시각(ms) 이후에 서버에 생성된 기록(created_at)만 적격이다.
  -- 최초 동의만 최근 30일 기록을 포함하고, 변경·재동의는 그 이후 기록부터 포함한다.
  eligible_from_ms bigint not null,
  check (consent = (granted_at is not null))
);
alter table peer_preferences enable row level security;
revoke all on table peer_preferences from public, anon, authenticated, service_role;

-- AI 동의 철회 및 전체 초기화 시 통계 동의는 무효화하되, 연령대 변경
-- 제한 확인용 band·band_confirmed_at은 남긴다(재동의 우회 방지).
create function clear_peer_preference() returns trigger language plpgsql
set search_path = pg_catalog, check_private as $$
begin
  update peer_preferences set consent = false, granted_at = null
  where principal = new.principal;
  return new;
end $$;
revoke all on function clear_peer_preference() from public, anon, authenticated, service_role;
create trigger peer_epoch_changed after update of epoch on owners
for each row when (old.epoch is distinct from new.epoch) execute function clear_peer_preference();

-- 기록에 저장된 최종 점수만 사용한다. 재계산·모델 재호출은 없다.
-- 개인 기준선 및 일일 컨디션은 집계에서 제외한다.
create view peer_scores as
with candidates as (
  select r.principal, r.id, pref.band, r.body b, (r.body->>'snapshot')::jsonb s
  from peer_preferences pref
  join owners o on o.principal = pref.principal and o.epoch = pref.epoch and o.consent
  join records r on r.principal = pref.principal and r.kind = 'checks'
  where pref.consent
    and r.principal not like 'guest:%'
    and r.body->>'status' in ('valid','provisional')
    and r.body->'quality_ok' = '1'::jsonb
    and r.body->>'measurement_id' is not null
    -- 클라이언트 촬영 시각(captured_at)이 아니라 서버 생성 시각(created_at)으로
    -- 변경·재동의 이후 기록인지 판정한다. 생성 시각이 불명인 기록은 제외한다.
    and case when jsonb_typeof(r.body->'created_at') = 'number'
      then (r.body->>'created_at')::numeric >= pref.eligible_from_ms
      else false end
    and r.body->'captured_at' between
      to_jsonb(floor(extract(epoch from statement_timestamp()) * 1000) - 2592000000)
      and to_jsonb(floor(extract(epoch from statement_timestamp()) * 1000))
), scores as (
  select *, s#>'{evaluation,scoring}' sc,
    -- 코호트 동일성: 기록 생성 당시 저장된 버전들만 비교한다. 프롬프트 버전
    -- (promptVersion)이 없거나 비어 있는 레거시 기록은 아래 비어 있지 않은
    -- 문자열 검증에서 제외되며, 현재 버전을 소급 지정하지 않는다.
    jsonb_build_array(s->'algorithmVersion', s->'featureSchemaVersion', s->'modelVersion',
      s->'calibrationVersion', s->'configVersion', s->'configHash', s->'captureConfigVersion',
      s#>'{evaluation,scoring,vlmModel}', s#>'{evaluation,scoring,promptVersion}',
      s#>'{evaluation,scoring,rubricVersion}', s#>'{evaluation,scoring,scoringVersion}') as cohort
  from candidates
)
select principal, id, band, b->>'measurement_id' measurement_id, b->'revision' revision,
  b->'captured_at' captured_at, b->'score' score,
  cohort
from scores
where s#>'{baselineEligibility,recordQualityOk}' = 'true'::jsonb
  and s->'capturedAt' = b->'captured_at'
  and s#>>'{evaluation,version}' = 'evaluation-1.0.0'
  and s#>>'{evaluation,engine}' = 'basic' and s#>>'{v3,scoreKind}' = 'basic'
  and s#>'{evaluation,modelVersion}' = s->'modelVersion'
  and s#>'{evaluation,calibrationVersion}' = s->'calibrationVersion'
  and s->'algorithmVersion' = b->'algorithm_version'
  and s->'featureSchemaVersion' = b->'feature_schema_version'
  and s->'modelVersion' = b->'model_version'
  and s->'calibrationVersion' = b->'calibration_version'
  and s->'configVersion' = b->'config_version'
  and jsonb_typeof(b->'revision') = 'number'
  and not exists (
    select 1 from jsonb_array_elements(cohort) v
    where jsonb_typeof(v) <> 'string' or btrim(v#>>'{}') = ''
  )
  and sc->>'scoringMode' = 'hybrid' and sc->>'vlmStatus' = 'complete'
  and sc->>'scoringVersion' = 'hybrid-1.0.0' and sc->>'rubricVersion' = 'vlm-rubric-1.0.0'
  and sc->>'configVersion' = (s->>'configVersion') || ':hybrid-1.0.0'
  and sc->'appliedWeights' = '{"rule":0.3,"vlm":0.7}'::jsonb
  and sc->'ruleScore' = s#>'{v3,localScore}'
  and case when jsonb_typeof(sc->'ruleScore') = 'number' and jsonb_typeof(sc->'vlmScore') = 'number'
    and sc->'ruleScore' between '0'::jsonb and '100'::jsonb
    and sc->'vlmScore' between '0'::jsonb and '100'::jsonb
    then b->'score' = to_jsonb(floor((sc->>'ruleScore')::float8 * 0.3 +
      (sc->>'vlmScore')::float8 * 0.7 + 0.5))
    else false end;
revoke all on peer_scores from public, anon, authenticated, service_role;

create function public.check_peer(p_principal text, p_op text, p jsonb) returns jsonb
language plpgsql security definer set search_path = pg_catalog, check_private as $$
declare
  selected_band text;
  current_epoch bigint;
  totals jsonb;
  existing peer_preferences%rowtype;
  requested_band text;
  now_ts timestamptz := statement_timestamp();
  now_ms bigint := floor(extract(epoch from statement_timestamp()) * 1000);
begin
  if p_principal is null or p_principal = '' or p_principal like 'guest:%' then
    raise exception 'FORBIDDEN';
  end if;
  if p_op = 'set' then
    -- owners 행 잠금으로 같은 principal의 동시 변경을 직렬화한다.
    select epoch into strict current_epoch from owners where principal = p_principal for update;
    if p->'epoch' is distinct from to_jsonb(current_epoch) then raise exception 'STALE'; end if;
    if p->'band' = 'null'::jsonb and p->'consent' = 'false'::jsonb then
      -- 철회: 통계에서 제외하되 연령대 변경 제한 이력은 남긴다.
      update peer_preferences set consent = false, granted_at = null
      where principal = p_principal;
      return jsonb_build_object('band', null);
    end if;
    if p->'consent' is distinct from 'true'::jsonb
      or p->>'band' is null
      or p->>'band' not in ('18-19','20-24','25-29','30-34','35-39','40+') then
      raise exception 'FORBIDDEN';
    end if;
    requested_band := p->>'band';
    select * into existing from peer_preferences where principal = p_principal for update;
    if not found then
      -- 최초 확정: 최근 30일 기록부터 포함하고, 변경 제한 시계가 시작된다.
      insert into peer_preferences(principal, band, epoch, consent, granted_at,
        band_confirmed_at, eligible_from_ms)
      values(p_principal, requested_band, current_epoch, true, now_ts, now_ts,
        now_ms - 2592000000);
    elsif existing.band = requested_band then
      if not (existing.consent and existing.epoch = current_epoch) then
        -- 철회·epoch 변경 뒤 같은 연령대 재동의: 기존 적격성은 무효화하고
        -- 재동의 이후 기록부터 포함한다. 변경 제한 시계는 그대로 둔다.
        update peer_preferences set consent = true, granted_at = now_ts,
          epoch = current_epoch, eligible_from_ms = now_ms
        where principal = p_principal;
      end if;
      -- 이미 참여 중이면 멱등 재시도로 보고 적격성을 건드리지 않는다.
    else
      -- 초기 정책: 연령대 변경은 최초 확정·마지막 변경 후 30일에 1회만 허용한다.
      -- 철회 후 다른 연령대 재동의도 변경으로 취급해 우회를 막는다.
      if now_ts < existing.band_confirmed_at + interval '30 days' then
        raise exception 'PEER_BAND_LOCKED';
      end if;
      -- 변경 시 기존 적격성을 무효화하고 변경 이후 기록부터 포함한다.
      update peer_preferences set band = requested_band, consent = true,
        granted_at = now_ts, epoch = current_epoch, band_confirmed_at = now_ts,
        eligible_from_ms = now_ms
      where principal = p_principal;
    end if;
    return jsonb_build_object('band', requested_band);
  end if;
  if p_op is distinct from 'get' then raise exception 'FORBIDDEN'; end if;
  -- 조회 연령대는 서버 확정 속성만 쓴다. p에 band가 있어도 읽지 않는다.
  select pp.band into selected_band
  from peer_preferences pp
  join owners o on o.principal = pp.principal and o.epoch = pp.epoch
  where pp.principal = p_principal and pp.consent;
  if selected_band is not null then
    with target as materialized (
      select score, cohort from peer_scores
      where principal = p_principal and measurement_id = p->>'measurementId'
        and revision = p->'revision' and band = selected_band
    ), latest as (
      select distinct on (r.principal) r.score
      from peer_scores r join target t on r.cohort = t.cohort
      where r.band = selected_band and r.principal <> p_principal
      order by r.principal, r.captured_at desc, r.revision desc, r.id desc
    )
    select jsonb_build_object('score',t.score,
      'lower',count(*) filter (where l.score < t.score),
      'equal',count(*) filter (where l.score = t.score),
      'higher',count(*) filter (where l.score > t.score),
      'calculatedAt',floor(extract(epoch from statement_timestamp()) * 1000))
    into totals from target t left join latest l on true group by t.score;
  end if;
  return jsonb_build_object('band',selected_band,'aggregate',totals);
end $$;
revoke all on function public.check_peer(text,text,jsonb) from public, anon, authenticated;
grant execute on function public.check_peer(text,text,jsonb) to service_role;
commit;
