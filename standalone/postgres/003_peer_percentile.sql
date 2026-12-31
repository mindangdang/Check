-- 001, 002 적용 후 Owner 승인으로만 실행. 롤백은 003_peer_percentile_down.sql.
begin;
set local search_path = check_private, pg_catalog;

create table peer_preferences (
  principal text primary key references owners on delete cascade,
  band text not null check (band in ('18-19','20-24','25-29','30-34','35-39','40+')),
  epoch bigint not null,
  granted_at timestamptz not null default statement_timestamp()
);
alter table peer_preferences enable row level security;

-- AI 동의 철회 및 전체 초기화 시 기존 연령대도 폐기한다.
create function clear_peer_preference() returns trigger language plpgsql
set search_path = pg_catalog, check_private as $$
begin
  delete from peer_preferences where principal = new.principal;
  return new;
end $$;
create trigger peer_epoch_changed after update of epoch on owners
for each row when (old.epoch is distinct from new.epoch) execute function clear_peer_preference();

-- 기록에 저장된 최종 점수만 사용한다. 개인 기준선 및 일일 컨디션은 집계에서 제외한다.
create view peer_scores as
with candidates as (
  select r.principal, r.id, pref.band, r.body b, (r.body->>'snapshot')::jsonb s
  from peer_preferences pref
  join owners o on o.principal = pref.principal and o.epoch = pref.epoch and o.consent
  join records r on r.principal = pref.principal and r.kind = 'checks'
  where r.principal not like 'guest:%'
    and r.body->>'status' in ('valid','provisional')
    and r.body->'quality_ok' = '1'::jsonb
    and r.body->>'measurement_id' is not null
    and r.body->'captured_at' between
      to_jsonb(floor(extract(epoch from statement_timestamp()) * 1000) - 2592000000)
      and to_jsonb(floor(extract(epoch from statement_timestamp()) * 1000))
), scores as (
  select *, s#>'{evaluation,scoring}' sc,
    jsonb_build_array(s->'algorithmVersion', s->'featureSchemaVersion', s->'modelVersion',
      s->'calibrationVersion', s->'configVersion', s->'configHash', s->'captureConfigVersion',
      s#>'{evaluation,scoring,vlmModel}') as cohort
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

create function public.check_peer(p_principal text, p_op text, p jsonb) returns jsonb
language plpgsql security definer set search_path = pg_catalog, check_private as $$
declare
  selected_band text;
  current_epoch bigint;
  totals jsonb;
begin
  if p_principal is null or p_principal = '' or p_principal like 'guest:%' then
    raise exception 'FORBIDDEN';
  end if;
  if p_op = 'set' then
    select epoch into strict current_epoch from owners where principal = p_principal for update;
    if p->'epoch' is distinct from to_jsonb(current_epoch) then raise exception 'STALE'; end if;
    if p->'band' = 'null'::jsonb and p->'consent' = 'false'::jsonb then
      delete from peer_preferences where principal = p_principal;
    elsif p->'consent' = 'true'::jsonb then
      insert into peer_preferences(principal, band, epoch) values(p_principal, p->>'band', current_epoch)
      on conflict (principal) do update set band = excluded.band, epoch = excluded.epoch,
        granted_at = excluded.granted_at;
    else
      raise exception 'FORBIDDEN';
    end if;
    return jsonb_build_object('band',p->'band');
  end if;
  if p_op is distinct from 'get' then raise exception 'FORBIDDEN'; end if;
  select band into selected_band from peer_preferences where principal = p_principal;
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
