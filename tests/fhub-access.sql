-- Run only against an isolated FHub development database. All fixtures roll back.
\set ON_ERROR_STOP on
begin;
create function pg_temp.check_result(condition boolean, message text) returns void language plpgsql as $$
begin
  if condition is distinct from true then raise exception 'Assertion failed: %', message; end if;
end;
$$;
create function pg_temp.use_account(account uuid) returns void language plpgsql as $$
begin
  perform set_config('request.jwt.claim.sub', account::text, true);
  perform set_config('request.jwt.claims', jsonb_build_object('sub', account, 'role', 'authenticated')::text, true);
end;
$$;

insert into public.fhub_members(id,name,role) values
 ('d0000000-0000-4000-8000-000000000001','Test owner','owner'),
 ('d0000000-0000-4000-8000-000000000002','Test admin','admin'),
 ('d0000000-0000-4000-8000-000000000003','Test developer','developer'),
 ('d0000000-0000-4000-8000-000000000004','Test observer','observer');
set local role anon;
do $$
begin
  begin
    perform count(*) from public.fhub_entries;
    raise exception 'Anonymous table access should be denied';
  exception when insufficient_privilege then null;
  end;
  begin
    perform public.fhub_touch();
    raise exception 'Anonymous RPC should be denied';
  exception when insufficient_privilege then null;
  end;
end;
$$;

set local role authenticated;
select pg_temp.use_account('d0000000-0000-4000-8000-000000000001');
select id as project from public.fhub_save_entry(
  'project',null,null,'Test project','','{"status":"active","version":"0.1"}',null,null,false
) \gset
select id as private_project from public.fhub_save_entry(
  'project',null,null,'Private project','','{"status":"active"}',null,null,false
) \gset
select public.fhub_set_project_member(:'project','d0000000-0000-4000-8000-000000000003',true);
select public.fhub_set_project_member(:'project','d0000000-0000-4000-8000-000000000004',true);

select pg_temp.use_account('d0000000-0000-4000-8000-000000000099');
select pg_temp.check_result(not public.fhub_touch(), 'no workspace membership');
select pg_temp.check_result((select count(*)=0 from public.fhub_entries), 'outsider reads no projects');
select pg_temp.check_result((select count(*)=0 from public.fhub_members), 'outsider reads no membership');

select pg_temp.use_account('d0000000-0000-4000-8000-000000000002');
select pg_temp.check_result((select count(*) from public.fhub_entries where id in (:'project', :'private_project'))=2, 'admin scope');
do $$
begin
  begin
    perform public.fhub_set_member('d0000000-0000-4000-8000-000000000099','Promoted','owner',true);
    raise exception 'Admin must not assign owner';
  exception when insufficient_privilege then null;
  end;
end;
$$;

select pg_temp.use_account('d0000000-0000-4000-8000-000000000003');
select pg_temp.check_result(public.fhub_touch(), 'developer heartbeat');
select pg_temp.check_result((select last_seen is not null from public.fhub_members where id = auth.uid()), 'server time recorded');
select pg_temp.check_result((select count(*) from public.fhub_entries where id = :'private_project')=0, 'developer is project-scoped');
select id as task from public.fhub_save_entry('task',:'project',null,'Test task','',
 '{"status":"planned","priority":"high","assignee":"d0000000-0000-4000-8000-000000000003","subtasks":[{"text":"Check","done":false}]}',
 null,null,false) \gset
select pg_temp.check_result((select author=auth.uid() from public.fhub_entries where id=:'task'), 'author comes from Auth');
select revision from public.fhub_save_entry('task',null,null,'Test task','Description',
 '{"status":"done","priority":"high","assignee":"d0000000-0000-4000-8000-000000000003","subtasks":[{"text":"Check","done":true}]}',
 :'task',1,false);
select pg_temp.check_result((select count(*)=1 from public.fhub_activity where entry_id=:'task' and event='task_done'), 'completion event and audit');
select set_config('fhub.test_task', :'task', true);
do $$
begin
  begin
    perform public.fhub_save_entry('task',null,null,'Stale update','','{"status":"planned","priority":"normal"}',
      current_setting('fhub.test_task')::uuid,1,false);
    raise exception 'Stale edits must fail';
  exception when serialization_failure then null;
  end;
end;
$$;

select id as folder from public.fhub_save_entry('folder',:'project',null,'Some folder','', '{}',null,null,false) \gset
select id as version_one, object_key as key_one, entry_id as file from public.fhub_reserve_file(:'project',:'folder','source.txt',3,'First') \gset
insert into storage.objects (bucket_id,name,metadata) values ('fhub-files',:'key_one','{"size":3}');
select status from public.fhub_finish_file(:'version_one');
select id as version_two, object_key as key_two from public.fhub_reserve_file(:'project',:'folder','source.txt',6,'Second') \gset
insert into storage.objects (bucket_id,name,metadata) values ('fhub-files',:'key_two','{"size":6}');
select status from public.fhub_finish_file(:'version_two');
select id as restored from public.fhub_restore_file(:'version_one') \gset
select pg_temp.check_result((select attrs->>'current_version'=:'restored' from public.fhub_entries where id=:'file'), 'restored version is current');
select pg_temp.check_result((select object_key=:'key_one' from public.fhub_versions where id=:'restored'), 'restore preserves immutable bytes');
select pg_temp.check_result((select count(*)=3 from public.fhub_versions where entry_id=:'file'), 'complete version history');
select pg_temp.check_result((select count(*)=2 from storage.objects where name in (:'key_one',:'key_two')), 'private object read by developer');
select revision as file_rev from public.fhub_entries where id=:'file' \gset
select title from public.fhub_save_entry('file',null,null,'renamed.txt','', '{}',:'file',:'file_rev',false);
select id as document from public.fhub_save_entry('document',:'project',null,'Doc','# Markdown',
  jsonb_build_object('category','Архитектура','attachments',jsonb_build_array(:'version_one')),null,null,false) \gset
select removed from public.fhub_save_entry('document',null,null,'Doc','', '{}',:'document',1,true);

select pg_temp.use_account('d0000000-0000-4000-8000-000000000004');
select pg_temp.check_result((select count(*)=1 from public.fhub_entries where id=:'task'), 'observer reads granted project');
select pg_temp.check_result((select count(*)=1 from storage.objects where name=:'key_one'), 'observer reads granted file');
do $$
begin
  begin
    perform public.fhub_save_entry('task',null,null,'Unauthorised','','{}',current_setting('fhub.test_task')::uuid,2,false);
    raise exception 'Observer write should fail';
  exception when insufficient_privilege then null;
  end;
  begin
    insert into storage.objects(bucket_id,name,metadata) values ('fhub-files','not-a-reservation','{}');
    raise exception 'Observer upload should fail';
  exception when insufficient_privilege then null;
  end;
end;
$$;

select pg_temp.use_account('d0000000-0000-4000-8000-000000000001');
select public.fhub_set_project_member(:'project','d0000000-0000-4000-8000-000000000004',false);
select public.fhub_set_member('d0000000-0000-4000-8000-000000000003','Test developer','developer',false);
select pg_temp.use_account('d0000000-0000-4000-8000-000000000004');
select pg_temp.check_result((select count(*)=0 from public.fhub_entries where id=:'task'), 'project revocation is immediate in SQL');
select pg_temp.check_result((select count(*)=0 from storage.objects where name=:'key_one'), 'project revocation protects Storage');
select pg_temp.use_account('d0000000-0000-4000-8000-000000000003');
select pg_temp.check_result((select count(*)=0 from public.fhub_versions where entry_id=:'file'), 'revocation protects version history');
select pg_temp.check_result(not public.fhub_touch(), 'revoked account no longer has access');
rollback;
