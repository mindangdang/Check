-- 신규 Supabase 프로젝트 전용. 구 001이 이미 적용된 환경은 중단한다.
begin;
create schema check_private;
revoke all on schema check_private from public, anon, authenticated, service_role;
set local search_path = check_private, pg_catalog;

create table owners (
  principal text primary key,
  version bigint not null default 0,
  epoch bigint not null default 0,
  consent boolean not null default false
);
create sequence record_id;
create table records (
  principal text not null references owners,
  kind text not null check (kind in (
    'checks','baseline_state','anchor_baseline','settings','preference_pairs',
    'experiment_measurements','experiment_pairs','experiment_configs','canonical_inference_results',
    'longterm_photos','longterm_comparisons','viral_challenges','viral_friend_evals','content_analyses'
  )),
  body jsonb not null check (jsonb_typeof(body) = 'object'),
  id text generated always as (coalesce(body->>'id',body->>'cache_key',body->>'measurement_id')) stored,
  primary key (principal,kind,id),
  check (kind <> 'checks' or (
    (body->>'revision')::bigint > 0 and (body->>'score')::numeric between 0 and 100
    and body->>'date_key' is not null and body->>'snapshot' is not null
    and (body->>'measurement_id' is null or (
      length(body->>'measurement_id') between 8 and 80 and body->>'payload_hash' ~ '^[a-f0-9]{64}'
      and (body->>'snapshot')::jsonb#>>'{evaluation,measurementId}' = body->>'measurement_id'
    ))
    and (body->>'snapshot')::jsonb#>'{evaluation,score}' = body->'score'
    and (body->>'snapshot')::jsonb#>'{scoringSnapshot,finalScore}' = body->'score'
    and (body->>'snapshot')::jsonb#>'{evaluation,scoring,finalScore}' = body->'score'
    and ((body->>'snapshot')::jsonb#>>'{evaluation,scoring,ruleScore}')::numeric between 0 and 100
  ) is true)
);
create unique index check_day on records(principal,(body->>'date_key')) where kind='checks';
create unique index measurement on records(principal,kind,(body->>'measurement_id'))
  where kind in ('checks','experiment_measurements');
create unique index comparison on records(principal,(body->>'cache_key')) where kind='longterm_comparisons';
create unique index share_token on records(principal,kind,(body->>'token_hash'))
  where kind in ('viral_challenges','viral_friend_evals');
create unique index config_name on records(principal,(body->>'name')) where kind='experiment_configs';
create index share_expiry on records(((body->>'expires_at')::bigint))
  where kind in ('viral_challenges','viral_friend_evals');

-- 임시 평가와 저장 평가의 조회권. 사진 본문은 받지 않는다.
create table previews (
  principal text not null references owners,
  measurement text not null check (length(measurement) between 8 and 80),
  payload_hash text not null check (payload_hash ~ '^[a-f0-9]{64}$'),
  ticket uuid unique not null default gen_random_uuid(),
  epoch bigint not null,
  revision bigint,
  evaluation jsonb not null check (evaluation->>'measurementId' = measurement),
  settled jsonb,
  expires_at timestamptz not null default clock_timestamp()+interval '15 minutes',
  primary key(principal,measurement)
);
create index preview_expiry on previews(expires_at);
create table tombstones (
  principal text not null references owners,
  measurement text not null,
  expires_at timestamptz not null default clock_timestamp()+interval '90 days',
  primary key(principal,measurement)
);
create index tombstone_expiry on tombstones(expires_at);
create table requests (
  principal text not null references owners,
  key text not null,
  digest text not null check (digest ~ '^[a-f0-9]{64}$'),
  claim uuid not null default gen_random_uuid(),
  epoch bigint not null,
  revision bigint,
  guard jsonb not null,
  state text not null default 'running' check (state in ('running','completed','failed','cancelled','uncertain')),
  started_at timestamptz not null default clock_timestamp(),
  cost numeric not null check (cost >= 0),
  primary key(principal,key)
);
create index request_time on requests(started_at);
create index request_running on requests(started_at) where state='running';
create table budget (id int primary key check(id=1), paused boolean not null default false);
insert into budget(id) values(1);
alter table owners enable row level security;
alter table records enable row level security;
alter table previews enable row level security;
alter table tombstones enable row level security;
alter table requests enable row level security;
alter table budget enable row level security;
revoke all on all tables in schema check_private from public, anon, authenticated, service_role;
revoke all on all sequences in schema check_private from public, anon, authenticated, service_role;

-- 값과 열 이름을 SQL 문자열로 실행하지 않는다. principal은 모든 연산의 독립 조건이다.
create function matches(row_data jsonb, q jsonb) returns boolean
language sql immutable set search_path=pg_catalog as $$
  select coalesce(case when (q->>'any')::boolean then bool_or(ok) else bool_and(ok) end, true)
  from (
    select coalesce(case f->>'op'
      when '=' then row_data->(f->>'column') = f->'value'
      when '>' then row_data->(f->>'column') > f->'value'
      when '<' then row_data->(f->>'column') < f->'value'
      when '>=' then row_data->(f->>'column') >= f->'value'
      when '<=' then row_data->(f->>'column') <= f->'value'
      when 'in' then f->'value' @> jsonb_build_array(row_data->(f->>'column'))
      when 'prefix' then starts_with(row_data->>(f->>'column'), f->>'value')
      else false end, false) as ok
    from jsonb_array_elements(q->'filters') f
  ) predicates
$$;

create function retire_measurement(who text, mid text) returns void
language plpgsql set search_path=pg_catalog,check_private as $$
begin
  if mid is null then return; end if;
  insert into tombstones(principal,measurement) values(who,mid) on conflict do nothing;
  delete from previews where principal=who and measurement=mid;
  update requests set state='cancelled' where principal=who and key='content:'||mid;
end $$;

create function apply_record(who text, q jsonb) returns jsonb
language plpgsql set search_path=pg_catalog,check_private as $$
declare
  k text := q->>'table';
  mode text := q->>'mode';
  v jsonb := q->'values';
  old records%rowtype;
  rows_out jsonb;
  field text := q->>'conflict';
  m text;
begin
  if mode='select' then
    if (q->>'count')::boolean then
      return (select jsonb_build_array(jsonb_build_object('n',count(*))) from records
        where principal=who and kind=k and matches(body,q));
    end if;
    return (select coalesce(jsonb_agg(a.body),'[]') from (
      select body from records where principal=who and kind=k and matches(body,q)
      order by case when (q->>'descending')::boolean then body->(q->>'order') end desc,
               case when not (q->>'descending')::boolean then body->(q->>'order') end asc, id
      limit (q->>'limit')::integer
    ) a);
  elsif mode='insert' then
    if v->'id'='null'::jsonb then v := v || jsonb_build_object('id',nextval('record_id')); end if;
    if field is not null and field <> 'ignore' then
      if (k,field) not in (('settings','id'),('checks','date_key'),('experiment_configs','name')) then
        raise exception 'CONFLICT';
      end if;
      select * into old from records where principal=who and kind=k and body->field=v->field;
      if found then v := old.body || (q->'patch'); end if;
    end if;
    if k='checks' then
      m := v->>'measurement_id';
      if exists(select 1 from requests where principal=who and key='content:'||m
         and guard->>'payloadHash' is distinct from v->>'payload_hash') then raise exception 'CONFLICT'; end if;
      if (v->>'revision')::bigint <> coalesce((old.body->>'revision')::bigint,0)+1 then raise exception 'STALE'; end if;
      if exists(select 1 from tombstones where principal=who and measurement=m and expires_at>clock_timestamp())
         or exists(select 1 from previews where principal=who and measurement=m and payload_hash<>v->>'payload_hash') then
        raise exception 'CONFLICT';
      end if;
      if (v->>'snapshot')::jsonb#>>'{evaluation,analysisKey}' is not null and not exists (
        select 1 from previews where principal=who and measurement=m and expires_at>clock_timestamp()
          and settled->'evaluation'=(v->>'snapshot')::jsonb#>'{evaluation}'
      ) then raise exception 'STALE'; end if;
      perform retire_measurement(who,old.body->>'measurement_id');
      delete from previews where principal=who and measurement=m;
      if v->>'snapshot' is not null and (v->>'snapshot')::jsonb#>>'{evaluation,analysisKey}' is not null then
        update requests set revision=(v->>'revision')::bigint where principal=who and key='content:'||m and state='completed';
      end if;
      update requests set state='cancelled' where principal=who and key='content:'||m and state='running';
    end if;
    if old.id is not null then
      update records set body=v where principal=who and kind=k and id=old.id;
    elsif field='ignore' then
      insert into records(principal,kind,body) values(who,k,v) on conflict do nothing;
      if not found then return '[]'; end if;
    else
      insert into records(principal,kind,body) values(who,k,v);
    end if;
    return jsonb_build_array(v);
  elsif mode='update' then
    if k='checks' then raise exception 'STALE'; end if;
    if k='longterm_photos' then
      update requests set state='cancelled' where principal=who and state='running' and exists (
        select 1 from records where principal=who and kind=k and matches(body,q)
          and id in (guard#>>'{photos,0,id}',guard#>>'{photos,1,id}'));
    end if;
    with changed as (
      update records set body=body||v||case when (q->>'increment')::boolean
        then jsonb_build_object('revision',(body->>'revision')::bigint+1) else '{}'::jsonb end
      where principal=who and kind=k and matches(body,q) returning body
    ) select coalesce(jsonb_agg(body),'[]') into rows_out from changed;
    if k='baseline_state' and jsonb_array_length(rows_out)<>1 then raise exception 'STALE'; end if;
    return rows_out;
  elsif mode='delete' then
    if k='checks' then
      for m in select body->>'measurement_id' from records where principal=who and kind=k and matches(body,q)
      loop
        perform retire_measurement(who,m);
      end loop;
      if jsonb_array_length(q->'filters')=0 then
        delete from previews where principal=who;
        update owners set consent=false,epoch=epoch+1 where principal=who;
        update requests set state='cancelled' where principal=who;
      end if;
    elsif k='longterm_comparisons' then
      update requests set state='cancelled' where principal=who and key in (
        select 'comparison:'||(body->>'cache_key') from records
          where principal=who and kind=k and matches(body,q));
    elsif k='longterm_photos' then
      update requests set state='cancelled' where principal=who and state='running' and exists (
        select 1 from records where principal=who and kind=k and matches(body,q)
          and id in (guard#>>'{photos,0,id}',guard#>>'{photos,1,id}'));
    end if;
    delete from records where principal=who and kind=k and matches(body,q);
    return '[]';
  end if;
  raise exception 'CONFLICT';
end $$;

create function restore_rule(who text, measurement text, template jsonb) returns void
language plpgsql set search_path=pg_catalog,check_private as $$
declare
  item records%rowtype;
  snap jsonb;
  scoring jsonb;
  rule_score jsonb;
  derived boolean;
begin
  for item in select * from records where principal=who and kind='checks'
    and (measurement is null or body->>'measurement_id'=measurement)
  loop
    snap := (item.body->>'snapshot')::jsonb;
    scoring := snap#>'{evaluation,scoring}';
    rule_score := scoring->'ruleScore';
    derived := scoring->>'scoringMode'='hybrid' or scoring->>'vlmStatus' in ('complete','partial','unassessable');
    if derived then
      if jsonb_typeof(rule_score) <> 'number' or (rule_score::text)::numeric not between 0 and 100 then
        raise exception 'STALE';
      end if;
      snap := jsonb_set(snap,'{evaluation,score}',rule_score);
      snap := jsonb_set(snap,'{scoringSnapshot,finalScore}',rule_score);
      snap := jsonb_set(snap,'{evaluation,scoring}', template || jsonb_build_object(
        'ruleScore',rule_score,'finalScore',rule_score,'configVersion',scoring->'configVersion',
        'scoringVersion',scoring->'scoringVersion'));
      item.body := item.body || jsonb_build_object('score',rule_score);
    end if;
    if snap#>>'{v3,visionAnalysisStatus}' in ('ready','partial')
      or snap#>>'{v3,visionCategories}' is not null then
      snap := jsonb_set(snap,'{v3,visionAnalysisStatus}','"cancelled"');
      snap := jsonb_set(snap,'{v3,categoryScores}',coalesce(snap#>'{v3,localCategories}','null'::jsonb));
    elsif snap#>>'{v3,visionAnalysisStatus}' in ('running','pending') then
      snap := jsonb_set(snap,'{v3,visionAnalysisStatus}','"cancelled"');
    end if;
    snap := snap #- '{evaluation,analysisKey}' - 'vlm'
      #- '{v3,visionCategories}' #- '{v3,generalizedScore}' #- '{v3,visionModelVersion}'
      #- '{v3,visionCompletedAt}' #- '{v3,visionClaimedAt}' #- '{v3,rubric}' #- '{v3,advice}'
      #- '{v3,enhancedScore}';
    update records set body=item.body||jsonb_build_object('snapshot',snap::text,
      'revision',(item.body->>'revision')::bigint+1,'updated_at',(extract(epoch from clock_timestamp())*1000)::bigint)
      where principal=who and kind='checks' and id=item.id;
  end loop;
  delete from records where principal=who and kind='content_analyses'
    and (measurement is null or starts_with(id,measurement||':'));
  if measurement is null then
    delete from records where principal=who and kind='longterm_comparisons';
    delete from records where principal=who and kind='viral_challenges'
      and body->>'model_version' like '%"hybrid"%';
    update records set body=body||'{"challenger_score":null,"challenger_tags":null,"challenger_style_id":null,
    "challenger_self_estimate":null,"challenger_model_version":null,"challenger_calibration_version":null,
    "challenger_consent":0}'::jsonb
      where principal=who and kind='viral_challenges' and body->>'challenger_model_version' like '%"hybrid"%';
  end if;
end $$;

create function bump_baseline(who text) returns void language sql set search_path=pg_catalog,check_private as $$
  update records set body=body||jsonb_build_object('revision',(body->>'revision')::bigint+1,
    'updated_at',(extract(epoch from clock_timestamp())*1000)::bigint)
    where principal=who and kind='baseline_state' and id='1'
$$;

-- 모든 접근은 서버가 확인한 principal의 행 잠금으로 직렬화한다.
-- Luna 호출 중에는 트랜잭션을 열어 두지 않는다.
create function public.check_transition(p_principal text,p_op text,p jsonb) returns jsonb
language plpgsql security definer set search_path=pg_catalog,check_private as $$
declare
  o owners%rowtype;
  r requests%rowtype;
  a previews%rowtype;
  c records%rowtype;
  q jsonb;
  photo jsonb;
  result jsonb;
  snap jsonb;
  ev jsonb;
  m text := p->>'measurementId';
  request_key text := p->>'key';
  t timestamptz := clock_timestamp();
  day_start timestamptz := date_trunc('day',t,'Asia/Seoul');
  month_start timestamptz := date_trunc('month',t,'UTC');
  now_ms bigint := (extract(epoch from t)*1000)::bigint;
  changed boolean := false;
  charge numeric;
begin
  if p_op='ready' then
    return (select to_jsonb(id) from budget where id=1);
  end if;
  if nullif(p_principal,'') is null then raise exception 'STALE'; end if;
  insert into owners(principal) values(p_principal) on conflict do nothing;
  select * into strict o from owners where principal=p_principal for update;
  if p_op='context' then
    insert into records(principal,kind,body) values(p_principal,'baseline_state',
      jsonb_build_object('id',1,'revision',0,'updated_at',now_ms)) on conflict do nothing;
    delete from previews where principal=p_principal and expires_at<=t;
    delete from tombstones where principal=p_principal and expires_at<=t;
    update requests set state='cancelled' where principal=p_principal and state='completed'
      and revision is null and key like 'content:%' and not exists (
        select 1 from previews where principal=p_principal and measurement=guard->>'measurementId' and settled is not null);
    update requests set state='uncertain' where principal=p_principal and state='running'
      and started_at<=t-interval '90 seconds';
    return jsonb_build_object('version',o.version,'epoch',o.epoch);
  end if;
  if p_op='status' then
    select * into r from requests where principal=p_principal and key=request_key;
    if not found then return null; end if;
    if r.state='completed' then
      if r.guard ? 'photos' then
        select (body->>'result')::jsonb into snap from records where principal=p_principal and kind='longterm_comparisons'
          and body->>'cache_key'=r.digest;
      elsif r.revision is null then
        select settled->'result' into snap from previews where principal=p_principal
          and measurement=r.guard->>'measurementId' and epoch=o.epoch and expires_at>t;
      else
        select (body->>'result')::jsonb into snap from records where principal=p_principal and kind='content_analyses'
          and id=(r.guard->>'measurementId')||':'||r.digest;
      end if;
    end if;
    return jsonb_build_object('state',r.state,'revision',r.revision,'result',snap);
  end if;
  if p_op not in ('withdraw','finish') and
     (o.version is distinct from (p->>'version')::bigint or o.epoch is distinct from (p->>'epoch')::bigint) then
    raise exception 'STALE';
  end if;
  if p_op='records' then
    result := '[]';
    for q in select * from jsonb_array_elements(p->'operations') loop
      result := result || jsonb_build_array(apply_record(p_principal,q));
      changed := changed or q->>'mode'<>'select';
    end loop;
  elsif p_op='withdraw' then
    update owners set epoch=epoch+1, consent=false where principal=p_principal;
    delete from previews where principal=p_principal;
    update requests set state='cancelled' where principal=p_principal and
      (state='running' or m is null or key='content:'||m);
    perform restore_rule(p_principal,m,p->'rule');
    perform bump_baseline(p_principal);
    changed := true;
  elsif p_op in ('preview','issue') then
    select * into a from previews where principal=p_principal and measurement=m
      and expires_at>t and epoch=o.epoch;
    if p_op='preview' then
      if not found or (p ? 'ticket' and p->>'ticket' is distinct from a.ticket::text) then return null; end if;
      return jsonb_build_object('id',a.ticket,'revision',a.revision,'payloadHash',a.payload_hash,
        'evaluation',a.evaluation,'settled',a.settled);
    end if;
    if exists(select 1 from tombstones where principal=p_principal and measurement=m and expires_at>t) then
      raise exception 'STALE';
    end if;
    if a.payload_hash is not null and a.payload_hash<>p->>'payloadHash' then raise exception 'CONFLICT'; end if;
    if exists(select 1 from requests where principal=p_principal and key='content:'||m
       and guard->>'payloadHash' is distinct from p->>'payloadHash') then raise exception 'CONFLICT'; end if;
    select * into c from records where principal=p_principal and kind='checks' and body->>'measurement_id'=m;
    if (c.body->>'revision')::bigint is distinct from (p->>'revision')::bigint or
      (c.id is not null and (c.body->>'payload_hash' is distinct from p->>'payloadHash' or
        (c.body->>'snapshot')::jsonb->'evaluation' is distinct from p->'evaluation')) then
      raise exception 'STALE';
    end if;
    if a.ticket is not null and a.revision is not distinct from (p->>'revision')::bigint and
       coalesce(a.settled->'evaluation',a.evaluation)=p->'evaluation' then
      result := to_jsonb(a.ticket);
    else
      if a.settled is not null or exists(select 1 from requests where principal=p_principal
        and key='content:'||m and state='running') then raise exception 'STALE'; end if;
      delete from previews where principal=p_principal and measurement=m;
      insert into previews(principal,measurement,payload_hash,revision,evaluation,epoch)
        values(p_principal,m,p->>'payloadHash',(p->>'revision')::bigint,p->'evaluation',o.epoch)
        returning to_jsonb(ticket) into result;
      changed := true;
    end if;
  elsif p_op in ('claim','finish') then
    select * into r from requests where principal=p_principal and key=request_key;
    if p_op='claim' then
      if found then
        if r.digest is distinct from p->>'digest' then raise exception 'CONFLICT'; end if;
        if r.state='running' then raise exception 'RUNNING'; end if;
        if r.state='uncertain' then raise exception 'UNCERTAIN'; end if;
        raise exception 'FAILED';
      end if;
      r.guard := p->'guard';
      r.revision := (r.guard->>'revision')::bigint;
      r.epoch := o.epoch;
    else
      if not found or r.claim::text is distinct from p->>'claim' or r.epoch<>o.epoch
          or r.state<>'running' or not o.consent then raise exception 'STALE'; end if;
      if r.started_at<=t-interval '90 seconds' then raise exception 'UNCERTAIN'; end if;
      if p->'result'='null'::jsonb then
        update requests set state=case when (p->>'uncertain')::boolean then 'uncertain' else 'failed' end,
          cost=coalesce((p->>'cost')::numeric,cost)
          where principal=p_principal and key=request_key;
        return null;
      end if;
    end if;
    m := r.guard->>'measurementId';
    if m is not null then
      select * into a from previews where principal=p_principal and measurement=m and epoch=o.epoch
        and ticket::text=r.guard->>'ticket' and payload_hash=r.guard->>'payloadHash'
        and expires_at>t and settled is null;
      if not found or request_key<>'content:'||m or r.revision is distinct from a.revision or
          coalesce(a.evaluation->>'visionImageSha256',a.evaluation->>'imageSha256')
          is distinct from r.guard->>'imageHash' then raise exception 'STALE'; end if;
      select * into c from records where principal=p_principal and kind='checks' and body->>'measurement_id'=m;
      if (c.body->>'revision')::bigint is distinct from r.revision or
         (c.id is not null and (c.body->>'payload_hash'<>a.payload_hash or
          (c.body->>'snapshot')::jsonb->'evaluation' is distinct from a.evaluation)) then
        raise exception 'STALE';
      end if;
    else
      if jsonb_array_length(r.guard->'photos') is distinct from 2 or request_key not like 'comparison:%' then
        raise exception 'STALE';
      end if;
      for photo in select * from jsonb_array_elements(r.guard->'photos') loop
        if not exists(select 1 from records where principal=p_principal and kind='longterm_photos'
          and id=photo->>'id' and body->'revision'=photo->'revision' and body->'sha256'=photo->'sha256')
        then raise exception 'STALE'; end if;
      end loop;
    end if;
    if p_op='claim' then
      -- 한도 검사와 예약은 전체 사용자에 대해 직렬화한다.
      perform 1 from budget where id=1 and not paused for update;
      if not found then raise exception 'RATE_LIMIT'; end if;
      charge := (p->>'reserve')::numeric;
      if (select count(*) from requests where started_at>=day_start)>=(p->>'globalLimit')::int
        or (select count(*) from requests where principal=p_principal and started_at>=day_start)>=(p->>'dailyLimit')::int
        or (select count(*) from requests where principal=p_principal and started_at>=t-interval '1 minute')>=(p->>'minuteLimit')::int
        or (select count(*) from requests where state='running' and started_at>t-interval '90 seconds')>=8
        or (select count(*) from requests where principal=p_principal and state='running')>=2
        or ((p->>'dailyCost')::numeric>0 and charge+coalesce((select sum(cost) from requests where started_at>=day_start),0)>(p->>'dailyCost')::numeric)
        or ((p->>'monthlyCost')::numeric>0 and charge+coalesce((select sum(cost) from requests where started_at>=month_start),0)>(p->>'monthlyCost')::numeric)
      then raise exception 'RATE_LIMIT'; end if;
      update owners set consent=true where principal=p_principal;
      insert into requests(principal,key,digest,epoch,revision,guard,cost)
        values(p_principal,request_key,p->>'digest',o.epoch,r.revision,r.guard,charge)
        returning to_jsonb(claim) into result;
      -- 사용자 활동에 비례한 제한적 정리. 비용 집계 기간 내 예약은 보존한다.
      delete from tombstones where (principal,measurement) in (
        select principal,measurement from tombstones where expires_at<=t limit 100);
      delete from previews where ticket in (select ticket from previews where expires_at<=t limit 100);
      delete from requests where claim in (select claim from requests
        where started_at<t-make_interval(days=>(p->>'retentionDays')::int) limit 100);
      delete from records where (principal,kind,id) in (select principal,kind,id from records
        where kind in ('viral_challenges','viral_friend_evals') and (body->>'expires_at')::bigint<=now_ms limit 100);
      changed := true;
    else
      result := p->'result';
      if m is not null then
        ev := result->'evaluation';
        if ev->>'analysisKey' is distinct from m||':'||r.digest or
          ev->'scoring'->'ruleScore' is distinct from a.evaluation->'scoring'->'ruleScore' or
          ev->'score' is distinct from ev#>'{scoring,finalScore}' or
          ev-'scoring'-'score'-'analysisKey' is distinct from a.evaluation-'scoring'-'score'-'analysisKey'
        then raise exception 'STALE'; end if;
        if c.id is not null then
          snap := jsonb_set((c.body->>'snapshot')::jsonb,'{evaluation}',ev);
          snap := jsonb_set(snap,'{scoringSnapshot,finalScore}',ev->'score');
          r.revision := r.revision+1;
          update records set body=body||jsonb_build_object('snapshot',snap::text,'score',ev->'score',
            'revision',r.revision,'updated_at',now_ms) where principal=p_principal and kind='checks' and id=c.id;
          insert into records(principal,kind,body) values(p_principal,'content_analyses',
            jsonb_build_object('cache_key',ev->>'analysisKey','result',(result->'result')::text,'created_at',now_ms));
          perform bump_baseline(p_principal);
          update previews set revision=r.revision,evaluation=ev where ticket=a.ticket;
        else
          update previews set settled=result where ticket=a.ticket;
        end if;
      else
        q := result->'comparison';
        if request_key is distinct from 'comparison:'||(q->>'cacheKey') or
          q->'pastPhotoId' is distinct from r.guard#>'{photos,0,id}' or
          q->'currentPhotoId' is distinct from r.guard#>'{photos,1,id}' then raise exception 'STALE'; end if;
        insert into records(principal,kind,body) values(p_principal,'longterm_comparisons',jsonb_build_object(
          'id',q->'id','cache_key',q->'cacheKey','question_id',q->'questionId','past_photo_id',q->'pastPhotoId',
          'current_photo_id',q->'currentPhotoId','past_sha256',q->'pastSha256','current_sha256',q->'currentSha256',
          'prompt_version',q->'promptVersion','model_version',q->'modelVersion','result',q->'result','created_at',q->'createdAt'));
      end if;
      update requests set state='completed', revision=r.revision, cost=coalesce((p->>'cost')::numeric,cost)
        where principal=p_principal and key=request_key;
      update owners set version=version+1 where principal=p_principal;
      return to_jsonb(r.revision);
    end if;
  else raise exception 'CONFLICT';
  end if;
  if changed then
    update owners set version=version+1 where principal=p_principal returning * into o;
  end if;
  return jsonb_build_object('version',o.version,'epoch',o.epoch,'value',result);
end $$;

revoke all on all functions in schema check_private from public, anon, authenticated, service_role;
revoke all on function public.check_transition(text,text,jsonb) from public, anon, authenticated;
grant execute on function public.check_transition(text,text,jsonb) to service_role;
notify pgrst, 'reload schema';
commit;
