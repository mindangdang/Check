-- 격리된 테스트 DB에서 001~003 적용 뒤 psql -v ON_ERROR_STOP=1 -f tests/peer-postgres.sql
begin;
set local search_path = check_private, pg_catalog;
insert into owners(principal,consent)
select 'peer-'||n, true from generate_series(0,220) n;
insert into owners(principal,consent) values ('guest:peer',true);
insert into peer_preferences(principal,band,epoch,consent,granted_at,eligible_from_ms)
select principal,'20-24',0,true,statement_timestamp(),0
from owners where principal like 'peer-%' or principal = 'guest:peer';
-- 최초 동의 경로를 따로 검증할 계정은 확정 이력이 없는 상태로 둔다.
delete from peer_preferences where principal in ('peer-212','peer-213');

-- 동일 점수의 Rule과 Luna를 사용한 테스트용 저장 레코드.
create function pg_temp.add_score(who text, points int, days int, variant text default '') returns void
language plpgsql as $$
declare
  taken bigint := floor(extract(epoch from statement_timestamp())*1000) - days*86400000::bigint;
  mid text := 'test-score-'||days;
  version text := case when variant='version' then 'config-2' else 'config-1' end;
  created bigint := taken - case variant
    when 'old-created' then 31*86400000::bigint
    when 'backdated-created' then 2*86400000::bigint else 0 end;
  sc jsonb;
  snap jsonb;
begin
  sc := jsonb_build_object('ruleScore',points,'vlmScore',points,'finalScore',points,
    'scoringMode',case when variant='rule' then 'rule_only' else 'hybrid' end,
    'vlmStatus',case when variant='partial' then 'partial' else 'complete' end,
    'scoringVersion','hybrid-1.0.0','configVersion',version||':hybrid-1.0.0',
    'vlmModel','test-model','rubricVersion','vlm-rubric-1.0.0',
    'promptVersion',case variant when 'prompt' then 'test-prompt-2'
      when 'empty-prompt' then '' else 'test-prompt-1' end,
    'appliedWeights','{"rule":0.3,"vlm":0.7}'::jsonb);
  if variant='legacy-prompt' then sc := sc - 'promptVersion'; end if;
  snap := jsonb_build_object('capturedAt',taken,'featureSchemaVersion','test-features',
    'captureConfigVersion','test-capture','configVersion',version,'configHash','test-hash',
    'algorithmVersion','test-algo','calibrationVersion','test-calib','modelVersion','test-algo',
    'baselineEligibility',jsonb_build_object('recordQualityOk',true),
    'scoringSnapshot',jsonb_build_object('finalScore',points),
    'v3',jsonb_build_object('scoreKind','basic','localScore',points),
    'evaluation',jsonb_build_object('measurementId',mid,'score',points,'scoring',sc,
      'engine',case when variant='engine' then 'learned' else 'basic' end,
      'version','evaluation-1.0.0','modelVersion','test-algo','calibrationVersion','test-calib'));
  insert into records(principal,kind,body) values(who,'checks',jsonb_build_object(
    'date_key',current_date-days,'measurement_id',mid,'payload_hash',repeat('a',64),
    'status','provisional','revision',1,'captured_at',taken,'created_at',created,
    'updated_at',taken,'score',points,
    'quality_ok',case when variant='quality' then 0 else 1 end,'snapshot',snap::text,
    'algorithm_version','test-algo','calibration_version','test-calib',
    'model_version','test-algo','config_version',version,'feature_schema_version','test-features'));
end $$;
do $$
begin
  perform pg_temp.add_score('peer-'||n,case when n < 176 then 75 when n < 180 then 86 else 90 end,1)
  from generate_series(1,200) n;
end $$;
do $$
declare
  target jsonb := '{"measurementId":"test-score-1","revision":1}';
  result jsonb;
begin
  perform pg_temp.add_score('peer-0',86,1);
  perform pg_temp.add_score('peer-0',30,2);
  perform pg_temp.add_score('peer-1',99,2);
  perform pg_temp.add_score('peer-1',99,0,'quality');
  perform pg_temp.add_score('peer-201',90,0,'rule');
  perform pg_temp.add_score('peer-202',90,0,'partial');
  perform pg_temp.add_score('peer-203',90,0,'version');
  perform pg_temp.add_score('peer-204',90,0,'engine');
  perform pg_temp.add_score('peer-205',90,31);
  perform pg_temp.add_score('peer-206',90,0);
  perform pg_temp.add_score('peer-207',90,0);
  perform pg_temp.add_score('peer-208',90,0);
  perform pg_temp.add_score('guest:peer',90,0);
  perform pg_temp.add_score('peer-209',90,0,'prompt');
  perform pg_temp.add_score('peer-210',90,0,'legacy-prompt');
  perform pg_temp.add_score('peer-211',90,0,'empty-prompt');
  update peer_preferences set band='25-29' where principal='peer-206';
  update owners set consent=false where principal='peer-207';
  delete from peer_preferences where principal='peer-208';
  result := public.check_peer('peer-0','get',target);
  -- 타 프롬프트 버전·프롬프트 버전 불명 레거시·빈 버전은 코호트에서 제외된다.
  assert result->'aggregate' @> '{"lower":175,"equal":4,"higher":21,"score":86}',result::text;
  assert result->>'band' = '20-24';
  -- 조회에 다른 연령대를 실어 보내도 서버 확정 연령대만 쓴다.
  result := public.check_peer('peer-0','get',target||'{"band":"25-29"}');
  assert result->>'band' = '20-24'
    and result->'aggregate' @> '{"lower":175,"equal":4,"higher":21}',result::text;
  -- 레거시 프롬프트 기록 본인은 비교 대상이 되지 않는다.
  assert public.check_peer('peer-210','get','{"measurementId":"test-score-0","revision":1}')
    -> 'aggregate' = 'null';
  assert public.check_peer('peer-0','get',target||'{"revision":2}') -> 'aggregate' = 'null';
  assert public.check_peer('peer-0','get',target||'{"measurementId":"test-score-0"}') -> 'aggregate' = 'null';
  assert not has_function_privilege('anon','public.check_peer(text,text,jsonb)','execute');
  assert not has_function_privilege('authenticated','public.check_peer(text,text,jsonb)','execute');
  assert has_function_privilege('service_role','public.check_peer(text,text,jsonb)','execute');
  assert not has_table_privilege('anon','check_private.peer_preferences','select');
  assert not has_table_privilege('authenticated','check_private.peer_preferences','select');
  assert not has_table_privilege('service_role','check_private.peer_preferences','select');
  assert not has_table_privilege('service_role','check_private.peer_scores','select');
  delete from records where principal='peer-200';
  assert public.check_peer('peer-0','get',target)#>>'{aggregate,higher}' = '20';
  perform public.check_peer('peer-199','set','{"band":null,"consent":false,"epoch":0}');
  assert public.check_peer('peer-0','get',target)#>>'{aggregate,higher}' = '19';
  update owners set epoch=1,consent=false where principal='peer-198';
  -- epoch 변경은 동의를 무효화하되 변경 제한 이력은 남긴다.
  assert exists (select 1 from peer_preferences
    where principal='peer-198' and band='20-24' and not consent);
  assert public.check_peer('peer-0','get',target)#>>'{aggregate,higher}' = '18';
  begin
    perform public.check_peer('peer-198','set','{"band":"20-24","consent":true,"epoch":0}');
    raise exception 'stale epoch accepted';
  exception when raise_exception then
    if sqlerrm <> 'STALE' then raise; end if;
  end;
  -- epoch 변경 뒤 다른 연령대 재동의로 30일 제한을 우회할 수 없다.
  update owners set consent=true where principal='peer-198';
  begin
    perform public.check_peer('peer-198','set','{"band":"25-29","consent":true,"epoch":1}');
    raise exception 'epoch reconsent bypass accepted';
  exception when raise_exception then
    if sqlerrm <> 'PEER_BAND_LOCKED' then raise; end if;
  end;
  -- 같은 연령대 재동의는 되지만 기존 기록 적격성은 돌아오지 않는다.
  perform public.check_peer('peer-198','set','{"band":"20-24","consent":true,"epoch":1}');
  assert public.check_peer('peer-0','get',target)#>>'{aggregate,higher}' = '18';
  -- 참여 중 다른 연령대 변경과, 철회 후 다른 연령대 재동의 모두 30일 제한에 걸린다.
  begin
    perform public.check_peer('peer-197','set','{"band":"25-29","consent":true,"epoch":0}');
    raise exception 'band change within 30 days accepted';
  exception when raise_exception then
    if sqlerrm <> 'PEER_BAND_LOCKED' then raise; end if;
  end;
  perform public.check_peer('peer-197','set','{"band":null,"consent":false,"epoch":0}');
  begin
    perform public.check_peer('peer-197','set','{"band":"25-29","consent":true,"epoch":0}');
    raise exception 'withdrawal reconsent bypass accepted';
  exception when raise_exception then
    if sqlerrm <> 'PEER_BAND_LOCKED' then raise; end if;
  end;
  perform public.check_peer('peer-197','set','{"band":"20-24","consent":true,"epoch":0}');
  assert public.check_peer('peer-0','get',target)#>>'{aggregate,higher}' = '17';
  -- 29일째 변경은 거부되고, 정확히 30일째 변경은 허용된다.
  update peer_preferences set band_confirmed_at = statement_timestamp() - interval '29 days'
  where principal='peer-195';
  begin
    perform public.check_peer('peer-195','set','{"band":"25-29","consent":true,"epoch":0}');
    raise exception 'band change at 29 days accepted';
  exception when raise_exception then
    if sqlerrm <> 'PEER_BAND_LOCKED' then raise; end if;
  end;
  update peer_preferences set band_confirmed_at = statement_timestamp() - interval '30 days'
  where principal='peer-196';
  result := public.check_peer('peer-196','set','{"band":"25-29","consent":true,"epoch":0}');
  assert result->>'band' = '25-29';
  -- 변경 전 기록은 새 연령대에서 조회되지 않고 옛 코호트에서도 빠진다.
  assert public.check_peer('peer-196','get',target)->'aggregate' = 'null';
  assert public.check_peer('peer-0','get',target)#>>'{aggregate,higher}' = '16';
  -- 변경 후 기록부터 새 연령대 코호트에 포함된다(25-29의 peer-206 한 명과 동점).
  perform pg_temp.add_score('peer-196',90,0);
  result := public.check_peer('peer-196','get','{"measurementId":"test-score-0","revision":1}');
  assert result->>'band' = '25-29'
    and result->'aggregate' @> '{"lower":0,"equal":1,"higher":0,"score":90}',result::text;
  -- 촬영 시각이 변경 이후여도 서버 생성 시각이 변경 전인 기록은 제외된다.
  perform pg_temp.add_score('peer-214',90,0,'backdated-created');
  update peer_preferences set band_confirmed_at = statement_timestamp() - interval '30 days'
  where principal='peer-214';
  perform public.check_peer('peer-214','set','{"band":"25-29","consent":true,"epoch":0}');
  assert public.check_peer('peer-214','get','{"measurementId":"test-score-0","revision":1}')
    ->'aggregate' = 'null';
  -- 최초 동의는 최근 30일 기록을 포함하지만, 그보다 오래전에 생성된 기록은 제외한다.
  perform pg_temp.add_score('peer-212',86,1);
  perform public.check_peer('peer-212','set','{"band":"20-24","consent":true,"epoch":0}');
  assert public.check_peer('peer-212','get',target)->'aggregate' <> 'null';
  perform pg_temp.add_score('peer-213',86,1,'old-created');
  perform public.check_peer('peer-213','set','{"band":"20-24","consent":true,"epoch":0}');
  assert public.check_peer('peer-213','get',target)->'aggregate' = 'null';
  raise notice 'peer cohort, prompt version, band lock, eligibility, access and withdrawal passed';
end $$;
rollback;
