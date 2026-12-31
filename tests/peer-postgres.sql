-- 격리된 테스트 DB에서 001~003 적용 뒤 psql -v ON_ERROR_STOP=1 -f tests/peer-postgres.sql
begin;
set local search_path = check_private, pg_catalog;
insert into owners(principal,consent)
select 'peer-'||n, true from generate_series(0,208) n;
insert into owners(principal,consent) values ('guest:peer',true);
insert into peer_preferences(principal,band,epoch)
select principal,'20-24',0 from owners where principal like 'peer-%' or principal = 'guest:peer';

-- 동일 점수의 Rule과 Luna를 사용한 테스트용 저장 레코드.
create function pg_temp.add_score(who text, points int, days int, variant text default '') returns void
language plpgsql as $$
declare
  taken bigint := floor(extract(epoch from statement_timestamp())*1000) - days*86400000::bigint;
  mid text := 'test-score-'||days;
  version text := case when variant='version' then 'config-2' else 'config-1' end;
  sc jsonb;
  snap jsonb;
begin
  sc := jsonb_build_object('ruleScore',points,'vlmScore',points,'finalScore',points,
    'scoringMode',case when variant='rule' then 'rule_only' else 'hybrid' end,
    'vlmStatus',case when variant='partial' then 'partial' else 'complete' end,
    'scoringVersion','hybrid-1.0.0','configVersion',version||':hybrid-1.0.0',
    'vlmModel','test-model','rubricVersion','vlm-rubric-1.0.0',
    'appliedWeights','{"rule":0.3,"vlm":0.7}'::jsonb);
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
    'status','provisional','revision',1,'captured_at',taken,'score',points,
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
  update peer_preferences set band='25-29' where principal='peer-206';
  update owners set consent=false where principal='peer-207';
  delete from peer_preferences where principal='peer-208';
  result := public.check_peer('peer-0','get',target);
  assert result->'aggregate' @> '{"lower":175,"equal":4,"higher":21,"score":86}',result::text;
  assert public.check_peer('peer-0','get',target||'{"revision":2}') -> 'aggregate' = 'null';
  assert public.check_peer('peer-0','get',target||'{"measurementId":"test-score-0"}') -> 'aggregate' = 'null';
  assert not has_function_privilege('anon','public.check_peer(text,text,jsonb)','execute');
  assert not has_function_privilege('authenticated','public.check_peer(text,text,jsonb)','execute');
  delete from records where principal='peer-200';
  assert public.check_peer('peer-0','get',target)#>>'{aggregate,higher}' = '20';
  perform public.check_peer('peer-199','set','{"band":null,"consent":false,"epoch":0}');
  assert public.check_peer('peer-0','get',target)#>>'{aggregate,higher}' = '19';
  update owners set epoch=1,consent=false where principal='peer-198';
  assert not exists (select 1 from peer_preferences where principal='peer-198');
  assert public.check_peer('peer-0','get',target)#>>'{aggregate,higher}' = '18';
  begin
    perform public.check_peer('peer-198','set','{"band":"20-24","consent":true,"epoch":0}');
    raise exception 'stale epoch accepted';
  exception when raise_exception then
    if sqlerrm <> 'STALE' then raise; end if;
  end;
  raise notice 'peer cohort, exclusions, revision, access, deletion and withdrawal passed';
end $$;
rollback;
