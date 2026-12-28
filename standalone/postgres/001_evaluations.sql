-- 신규 프로젝트용. 기존 SQLite migration과 분리. Owner 승인 후 별도 적용.
begin;
create schema check_private;
revoke all on schema check_private from public, anon, authenticated;
create table check_private.owners (
  principal text primary key,
  settings jsonb not null default '{}',
  consent boolean not null default false,
  epoch bigint not null default 0,
  baseline_revision bigint not null default 0
);
create table check_private.evaluations (
  principal text references check_private.owners,
  measurement_id text not null check (length(measurement_id) between 8 and 80),
  payload_hash text not null check (payload_hash ~ '^[0-9a-f]{64}$'),
  date_key date,
  revision bigint not null default 1,
  rule_score numeric check (rule_score between 0 and 100),
  score numeric check (score between 0 and 100),
  snapshot jsonb,
  analysis jsonb,
  analysis_key text,
  saved boolean not null default false,
  deleted boolean not null default false,
  expires_at timestamptz default now() + interval '15 minutes',
  primary key (principal, measurement_id),
  check (saved = (expires_at is null)),
  check (not deleted or (snapshot is null and analysis is null and not saved and
    date_key is null and score is null and rule_score is null)),
  check (deleted or (snapshot is not null and date_key is not null and rule_score is not null and score is not null and
    (snapshot#>>'{evaluation,scoring,ruleScore}')::numeric is not distinct from rule_score and
    (snapshot#>>'{evaluation,score}')::numeric is not distinct from score and
    (snapshot#>>'{evaluation,scoring,finalScore}')::numeric is not distinct from score and
    (snapshot#>>'{scoringSnapshot,finalScore}')::numeric is not distinct from score)),
  check ((analysis is null) = (analysis_key is null))
);
create unique index one_per_day on check_private.evaluations(principal,date_key) where saved;
create index evaluation_expiry on check_private.evaluations(expires_at) where not saved;
create table check_private.requests (
  principal text references check_private.owners,
  request_key text not null check (length(request_key) between 1 and 200),
  measurement_id text not null,
  digest text not null check (digest ~ '^[0-9a-f]{64}$'),
  claim uuid not null,
  epoch bigint not null,
  revision bigint not null,
  state text not null check (state in ('running','completed','cancelled','failed','uncertain')),
  started_at timestamptz not null default clock_timestamp(),
  lease_until timestamptz not null default clock_timestamp() + interval '2 minutes',
  primary key (principal,request_key)
);
create unique index one_running on check_private.requests(principal,measurement_id) where state='running';
create index usage_window on check_private.requests(started_at);
alter table check_private.owners enable row level security;
alter table check_private.evaluations enable row level security;
alter table check_private.requests enable row level security;
revoke all on all tables in schema check_private from public, anon, authenticated, service_role;

-- PostgREST RPC 한 번이 한 트랜잭션이다. 외부 호출은 claim과 finish 사이에 수행한다.
create function public.check_transition(p_principal text, p_op text, p jsonb)
returns jsonb language plpgsql security definer set search_path = pg_catalog, check_private
as $$
declare
  o owners;
  e evaluations;
  r requests;
  m text := p->>'measurementId';
  k text := p->>'requestKey';
  t timestamptz := clock_timestamp();
  day_start timestamptz := date_trunc('day', t at time zone 'Asia/Seoul') at time zone 'Asia/Seoul';
begin
  if p_principal is null or p_principal = '' then raise exception 'FORBIDDEN'; end if;
  insert into owners(principal) values(p_principal) on conflict do nothing;
  select * into strict o from owners where principal=p_principal for update;
  update requests set state='uncertain' where principal=p_principal and state='running' and lease_until<=t;
  delete from requests where principal=p_principal and started_at<t-interval '90 days';
  delete from evaluations where principal=p_principal and expires_at<=t;
  if p_op='context' then return to_jsonb(o); end if;
  if p_op='list' then
    return coalesce((select jsonb_agg(to_jsonb(s) order by date_key desc)
      from evaluations s where principal=p_principal and saved),'[]'::jsonb);
  end if;
  if p_op='status' then
    return (select jsonb_build_object('state',state,'revision',revision)
      from requests where principal=p_principal and request_key=k);
  end if;
  if p_op in ('settings','consent','withdraw') then
    if o.epoch is distinct from (p->>'epoch')::bigint then raise exception 'STALE'; end if;
    update owners set epoch=epoch+1,
      settings=case when p_op='settings' then p->'settings' else settings end,
      consent=case when p_op='withdraw' then false when p_op='consent' then true else consent end
      where principal=p_principal returning * into o;
    update requests set state='cancelled' where principal=p_principal and state='running';
    if p_op='withdraw' then
      update owners set baseline_revision=baseline_revision+1 where principal=p_principal returning * into o;
      update requests set state='cancelled' where principal=p_principal and state='completed';
      update evaluations set revision=revision+1, score=rule_score, analysis=null, analysis_key=null,
        snapshot=jsonb_set(jsonb_set(jsonb_set(snapshot #- '{evaluation,analysisKey}',
          '{evaluation,scoring}', jsonb_build_object('ruleScore',rule_score,'vlmScore',null,
            'finalScore',rule_score,'appliedWeights',jsonb_build_object('rule',1,'vlm',0),
            'scoringMode','rule_only','vlmStatus','not_requested','vlmModel',null,'rubricVersion',null,
            'configVersion',snapshot#>'{evaluation,scoring,configVersion}',
            'scoringVersion',snapshot#>'{evaluation,scoring,scoringVersion}')),
          '{evaluation,score}',to_jsonb(rule_score)), '{scoringSnapshot,finalScore}',to_jsonb(rule_score))
        where principal=p_principal and not deleted;
    end if;
    return to_jsonb(o);
  end if;

  select * into e from evaluations where principal=p_principal and measurement_id=m for update;
  if p_op='create' then
    if e.deleted or (found and e.payload_hash is distinct from p->>'payloadHash') then raise exception 'CONFLICT'; end if;
    if found then
      if p->>'save'='true' and not e.saved then raise exception 'STALE'; end if;
      return to_jsonb(e);
    end if;
    if o.epoch is distinct from (p->>'epoch')::bigint or
       o.baseline_revision is distinct from (p->>'baselineRevision')::bigint then raise exception 'STALE'; end if;
    insert into evaluations(principal,measurement_id,payload_hash,date_key,rule_score,score,snapshot)
      values(p_principal,m,p->>'payloadHash',(p->>'dateKey')::date,
        (p#>>'{snapshot,evaluation,scoring,ruleScore}')::numeric,
        (p#>>'{snapshot,evaluation,score}')::numeric,p->'snapshot') returning * into e;
    if e.score<>e.rule_score or e.snapshot#>>'{evaluation,scoring,scoringMode}' is distinct from 'rule_only'
      or e.snapshot#>>'{evaluation,measurementId}' is distinct from m then raise exception 'INVALID_RULE'; end if;
    if p->>'save'='true' then
      update evaluations set saved=true,expires_at=null where principal=p_principal and measurement_id=m returning * into e;
      update owners set baseline_revision=baseline_revision+1 where principal=p_principal;
    end if;
    return to_jsonb(e);
  end if;
  if not found or e.deleted then raise exception 'MISSING'; end if;
  if p_op='read' then return to_jsonb(e); end if;
  if e.payload_hash is distinct from p->>'payloadHash' or e.revision is distinct from (p->>'revision')::bigint
    or o.epoch is distinct from (p->>'epoch')::bigint then raise exception 'STALE'; end if;
  if p_op in ('save','delete','cancel') then
    if p_op='save' and e.analysis_key is distinct from p->>'analysisKey' then raise exception 'STALE'; end if;
    if p_op='save' and e.saved then return to_jsonb(e); end if;
    if p_op='save' or (p_op='delete' and e.saved) then
      update owners set baseline_revision=baseline_revision+1 where principal=p_principal;
    end if;
    update requests set state='cancelled' where principal=p_principal and measurement_id=m
      and (state='running' or (p_op='delete' and state='completed'));
    if p_op='delete' then
      update evaluations set deleted=true,saved=false,expires_at=t+interval '90 days',
        date_key=null, score=null, rule_score=null, snapshot=null,analysis=null,analysis_key=null,revision=revision+1
        where principal=p_principal and measurement_id=m returning * into e;
      return jsonb_build_object('deleted',true,'revision',e.revision);
    elsif p_op='save' then
      update evaluations set saved=true,expires_at=null,revision=revision+1
        where principal=p_principal and measurement_id=m returning * into e;
    else
      update evaluations set revision=revision+1 where principal=p_principal and measurement_id=m returning * into e;
    end if;

    return to_jsonb(e);
  end if;

  if not o.consent then raise exception 'CONSENT_REQUIRED'; end if;
  select * into r from requests where principal=p_principal and request_key=k;
  if found and (r.measurement_id<>m or r.digest is distinct from p->>'digest') then raise exception 'CONFLICT'; end if;
  if p_op='claim' then
    if found then
      return jsonb_build_object('state',r.state,'row',case when r.state='completed' and e.analysis_key=k then to_jsonb(e) end);
    end if;
    if e.analysis is not null or exists(select 1 from requests where principal=p_principal and measurement_id=m
      and state in ('running','uncertain')) then raise exception 'ALREADY_CLAIMED'; end if;
    -- 전역 일일 예약 수와 분당 제한을 동시에 검사한다. 실패도 시도 1건으로 계산한다.
    perform pg_advisory_xact_lock(49320,1);
    if (select count(*) from requests where started_at>=day_start)>=(p->>'globalLimit')::int
      or (select count(*) from requests where principal=p_principal and started_at>=day_start)>=(p->>'dailyLimit')::int
      or (select count(*) from requests where principal=p_principal and started_at>=t-interval '1 minute')>=(p->>'minuteLimit')::int
      then raise exception 'RATE_LIMIT'; end if;
    insert into requests(principal,request_key,measurement_id,digest,claim,epoch,revision,state)
      values(p_principal,k,m,p->>'digest',gen_random_uuid(),o.epoch,e.revision,'running') returning * into r;
    return jsonb_build_object('state','claimed','claim',r.claim,'row',to_jsonb(e));
  end if;
  if not found or r.state<>'running' or r.claim is distinct from (p->>'claim')::uuid or r.epoch<>o.epoch
    or r.revision<>e.revision or r.lease_until<=clock_timestamp() then raise exception 'STALE'; end if;
  if p_op='failed' then
    update requests set state='failed' where principal=p_principal and request_key=k;
    return null;
  end if;
  if p_op is distinct from 'finish' or jsonb_typeof(p->'analysis') is distinct from 'object' then raise exception 'INVALID'; end if;
  update evaluations set revision=revision+1,analysis=p->'analysis',analysis_key=k,
    score=(p#>>'{scoring,finalScore}')::numeric,
    snapshot=jsonb_set(jsonb_set(jsonb_set(jsonb_set(snapshot,'{evaluation,scoring}',p->'scoring'),
      '{evaluation,analysisKey}',to_jsonb(k)), '{evaluation,score}',p#>'{scoring,finalScore}'),
      '{scoringSnapshot,finalScore}',p#>'{scoring,finalScore}')
    where principal=p_principal and measurement_id=m and revision=r.revision returning * into strict e;
  if e.saved then
    update owners set baseline_revision=baseline_revision+1 where principal=p_principal;
  end if;
  update requests set state='completed',revision=e.revision where principal=p_principal and request_key=k;
  return to_jsonb(e);
end $$;
revoke all on function public.check_transition(text,text,jsonb) from public, anon, authenticated;
grant execute on function public.check_transition(text,text,jsonb) to service_role;
commit;
