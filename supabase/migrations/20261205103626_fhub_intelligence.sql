create table public.fhub_project_memory (
  id uuid primary key default gen_random_uuid(),
  project_id uuid not null references public.fhub_entries(id),
  title text not null check (length(btrim(title)) between 1 and 150),
  category text not null check (length(btrim(category)) between 1 and 60),
  kind text not null check (kind in ('fact','proposal','decision')),
  body text not null check (length(btrim(body)) between 1 and 12000),
  source text not null default '' check (length(source) <= 450),
  stale boolean not null default false,
  author uuid not null default auth.uid() references public.fhub_members(id),
  revision integer not null default 1,
  updated_at timestamptz not null default now()
);
create index fhub_project_memory_by_project on public.fhub_project_memory(project_id,updated_at desc);
alter table public.fhub_project_memory enable row level security;
revoke all on public.fhub_project_memory from public,anon,authenticated;
grant select,delete on public.fhub_project_memory to authenticated;
grant insert(project_id,title,category,kind,body,source,stale) on public.fhub_project_memory to authenticated;
grant update(title,category,kind,body,source,stale) on public.fhub_project_memory to authenticated;
create policy fhub_memory_read on public.fhub_project_memory for select to authenticated
  using (fhub_private.can_read(project_id) and exists(select 1 from public.fhub_entries e where e.id=fhub_project_memory.project_id and e.kind='project' and not e.removed));
create policy fhub_memory_insert on public.fhub_project_memory for insert to authenticated
  with check (fhub_private.can_write(project_id) and author=(select auth.uid()) and revision=1
    and exists(select 1 from public.fhub_entries e where e.id=fhub_project_memory.project_id and e.kind='project' and not e.removed));
create policy fhub_memory_update on public.fhub_project_memory for update to authenticated
  using (fhub_private.can_write(project_id)) with check (fhub_private.can_write(project_id));
create policy fhub_memory_delete on public.fhub_project_memory for delete to authenticated
  using (fhub_private.can_write(project_id) and exists(select 1 from public.fhub_entries e where e.id=fhub_project_memory.project_id and e.kind='project' and not e.removed));

create function fhub_private.memory_revision() returns trigger language plpgsql set search_path = '' as $$
begin
  new.revision:=old.revision+1;
  new.updated_at:=clock_timestamp();
  return new;
end;
$$;
revoke all on function fhub_private.memory_revision() from public,anon,authenticated;
create trigger fhub_memory_revision before update on public.fhub_project_memory for each row execute function fhub_private.memory_revision();

-- This RPC is available only to the Edge function. The room lock is the same one
-- used by fhub_live_mutate, including for append, move, remove, and snapshot.
create function public.fhub_intelligence_apply(room_id uuid, actor_id uuid, changes jsonb)
returns jsonb language plpgsql set search_path = '' as $$
declare
  room public.fhub_live_sessions;
  document public.fhub_live_documents;
  role_key text;
  item jsonb;
  ids uuid[] := '{}';
  saved_id uuid;
begin
  if jsonb_typeof(changes) is distinct from 'array' or jsonb_array_length(changes) not between 1 and 6
      or octet_length(changes::text) > 1600000 then
    raise sqlstate 'PT400' using message='Недопустимый набор правок';
  end if;
  select s.* into room from public.fhub_live_sessions s
    join public.fhub_entries e on e.id=s.project_id and e.kind='project' and not e.removed and e.attrs->>'status' is distinct from 'archived'
    join public.fhub_github_repositories r on r.id=s.repository_id and r.active
    where s.id=room_id and s.ended_at is null for update of s;
  if not found then raise sqlstate 'PT410' using message='Рабочая сессия завершена'; end if;
  select role into role_key from public.fhub_members where id=actor_id and active;
  if not found or role_key not in ('owner','admin','developer') or not exists(
    select 1 from public.fhub_live_members m where m.session_id=room_id and m.member_id=actor_id and m.joined_at is not null
  ) or (role_key='developer' and not exists(
    select 1 from public.fhub_project_members g where g.project_id=room.project_id and g.member_id=actor_id and g.active
  )) then raise sqlstate 'PT403' using message='Нет прав на применение правок'; end if;
  for item in select value from jsonb_array_elements(changes) loop
    select * into document from public.fhub_live_documents
      where session_id=room_id and id=(item->>'document')::uuid and kind='file' and not deleted for update;
    if not found or document.path is distinct from item->>'path' or document.version is distinct from (item->>'version')::integer
      or document.id=any(ids) then raise sqlstate 'PT409' using message='Ревизия или путь файла изменились. Обновите контекст'; end if;
    if length(coalesce(item->>'state','')) not between 4 and 525000 then raise sqlstate 'PT400' using message='Недопустимое состояние документа'; end if;
    ids:=array_append(ids,document.id);
  end loop;
  if (select count(*) from public.fhub_live_snapshots where session_id=room_id)>=25 then
    raise sqlstate 'PT409' using message='Лимит снимков сессии исчерпан';
  end if;
  insert into public.fhub_live_snapshots(session_id,member_id,contents)
    select room_id,actor_id,jsonb_agg(to_jsonb(d)||jsonb_build_object('updates',(
      select coalesce(jsonb_agg(u.payload order by u.version),'[]'::jsonb) from public.fhub_live_updates u where u.document_id=d.id
    ))) from public.fhub_live_documents d where d.id=any(ids) returning id into saved_id;
  for item in select value from jsonb_array_elements(changes) loop
    update public.fhub_live_documents set state=item->>'state',version=version+1,state_version=version+1 where id=(item->>'document')::uuid;
    delete from public.fhub_live_updates where document_id=(item->>'document')::uuid;
  end loop;
  insert into public.fhub_live_history(session_id,member_id,action,details)
    values(room_id,actor_id,'snapshot',jsonb_build_object('id',saved_id,'reason','ai')),
          (room_id,actor_id,'ai_patch',jsonb_build_object('snapshot',saved_id,'files',cardinality(ids)));
  return jsonb_build_object('snapshot',saved_id,'files',cardinality(ids));
end;
$$;
revoke all on function public.fhub_intelligence_apply(uuid,uuid,jsonb) from public,anon,authenticated;
grant execute on function public.fhub_intelligence_apply(uuid,uuid,jsonb) to service_role;
