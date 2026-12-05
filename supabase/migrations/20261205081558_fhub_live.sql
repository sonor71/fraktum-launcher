create table public.fhub_live_sessions (
  id uuid primary key default gen_random_uuid(),
  project_id uuid not null,
  repository_id uuid not null,
  branch text not null,
  base_sha text not null check (base_sha ~ '^[0-9a-f]{40}$'),
  title text not null check (length(title) between 1 and 120),
  task_id uuid references public.fhub_entries(id),
  owner_id uuid not null references public.fhub_members(id),
  created_at timestamptz not null default now(),
  ended_at timestamptz,
  foreign key (repository_id, project_id) references public.fhub_github_repositories(id, project_id)
);
create index fhub_live_sessions_repo on public.fhub_live_sessions(repository_id, created_at desc);

create table public.fhub_live_members (
  session_id uuid not null references public.fhub_live_sessions(id) on delete cascade,
  member_id uuid not null references public.fhub_members(id),
  joined_at timestamptz,
  invited_by uuid references public.fhub_members(id),
  primary key (session_id, member_id)
);
-- Presence expires naturally. Rows contain only ephemeral state and are pruned on updates.
create table public.fhub_live_presence (
  session_id uuid not null references public.fhub_live_sessions(id) on delete cascade,
  member_id uuid not null references public.fhub_members(id),
  client_id uuid not null,
  updated_at timestamptz not null default now(),
  cursor_data jsonb,
  primary key (session_id, member_id, client_id)
);
create table public.fhub_live_documents (
  id uuid primary key default gen_random_uuid(),
  session_id uuid not null references public.fhub_live_sessions(id) on delete cascade,
  path text not null check (length(path) between 1 and 512),
  original_path text,
  kind text not null check (kind in ('file','folder')),
  deleted boolean not null default false,
  version int not null default 0,
  state_version int not null default 0,
  state text check (length(state) <= 525000),
  original_text text check (octet_length(original_text) <= 96000)
);
create unique index fhub_live_document_path on public.fhub_live_documents(session_id, path) where not deleted;
create index fhub_live_documents_session on public.fhub_live_documents(session_id);
create table public.fhub_live_updates (
  document_id uuid not null references public.fhub_live_documents(id) on delete cascade,
  version int not null,
  payload text not null check (length(payload) <= 350000),
  primary key (document_id, version)
);
create table public.fhub_live_batches (
  document_id uuid not null references public.fhub_live_documents(id) on delete cascade,
  batch uuid not null,
  version int not null,
  primary key (document_id, batch)
);
create table public.fhub_live_history (
  id bigint generated always as identity primary key,
  session_id uuid not null references public.fhub_live_sessions(id) on delete cascade,
  member_id uuid not null references public.fhub_members(id),
  action text not null,
  details jsonb not null default '{}',
  created_at timestamptz not null default now()
);
create index fhub_live_history_session on public.fhub_live_history(session_id, id desc);
create table public.fhub_live_snapshots (
  id uuid primary key default gen_random_uuid(),
  session_id uuid not null references public.fhub_live_sessions(id) on delete cascade,
  member_id uuid not null references public.fhub_members(id),
  created_at timestamptz not null default now(),
  contents jsonb not null
);
alter table public.fhub_live_sessions enable row level security;
alter table public.fhub_live_members enable row level security;
alter table public.fhub_live_presence enable row level security;
alter table public.fhub_live_documents enable row level security;
alter table public.fhub_live_updates enable row level security;
alter table public.fhub_live_batches enable row level security;
alter table public.fhub_live_history enable row level security;
alter table public.fhub_live_snapshots enable row level security;
revoke all on public.fhub_live_sessions, public.fhub_live_members, public.fhub_live_presence,
  public.fhub_live_documents, public.fhub_live_updates, public.fhub_live_batches,
  public.fhub_live_history, public.fhub_live_snapshots from public, anon, authenticated;
grant select,insert,update,delete on public.fhub_live_sessions, public.fhub_live_members,
  public.fhub_live_presence, public.fhub_live_documents, public.fhub_live_updates,
  public.fhub_live_batches, public.fhub_live_history, public.fhub_live_snapshots to service_role;
grant usage,select on sequence public.fhub_live_history_id_seq to service_role;

-- Serialize structural changes and update appends within a session. The invoker is the Edge
-- service, which independently validates GitHub rights, paths, and Yjs updates before calling it.
create function public.fhub_live_mutate(
  operation text, actor uuid, project uuid, repository uuid, room uuid, args jsonb
) returns jsonb language plpgsql security invoker set search_path = '' as $$
declare
  s public.fhub_live_sessions;
  d public.fhub_live_documents;
  editor boolean;
  manager boolean;
  member_role text;
  folder_path text;
  destination text;
  result jsonb;
  next_version int;
  event text;
  participant uuid;
  requested_version int;
begin
  select m.role into member_role from public.fhub_members m where m.id = actor and m.active;
  if not found or not exists (
    select 1 from public.fhub_github_repositories r join public.fhub_entries e on e.id = r.project_id
    where r.id = repository and r.project_id = project and r.active and not e.removed
  ) then raise sqlstate 'PT403' using message = 'Проект или репозиторий недоступен'; end if;
  manager := member_role in ('owner', 'admin');
  -- The Edge scope already checked project grants using the user's own JWT.
  if not manager and not exists (select 1 from public.fhub_project_members
    where project_id=project and member_id=actor and active)
    then raise sqlstate 'PT403' using message = 'Доступ к проекту отозван'; end if;
  editor := coalesce((args->>'canWrite')::boolean, false) and member_role <> 'observer'
    and exists (select 1 from public.fhub_entries where id=project and attrs->>'status' <> 'archived');

  if operation = 'create' then
    if not manager or not editor then raise sqlstate 'PT403' using message = 'Создавать сессии могут администратор и владелец проекта'; end if;
    insert into public.fhub_live_sessions (project_id,repository_id,branch,base_sha,title,task_id,owner_id)
      values(project,repository,args->>'branch',args->>'sha',args->>'title',(args->>'task')::uuid,actor) returning * into s;
    insert into public.fhub_live_members(session_id,member_id,joined_at) values(s.id,actor,now());
    insert into public.fhub_live_history(session_id,member_id,action) values(s.id,actor,'created');
    return to_jsonb(s);
  end if;

  select * into s from public.fhub_live_sessions where id = room and project_id = project and repository_id = repository for update;
  if not found then raise sqlstate 'PT404' using message = 'Сессия не найдена'; end if;
  if s.ended_at is not null then raise sqlstate 'PT409' using message = 'Сессия завершена'; end if;
  if operation = 'join' then
    insert into public.fhub_live_members(session_id,member_id,joined_at) values(room,actor,now())
      on conflict (session_id,member_id) do update set joined_at=excluded.joined_at
      where public.fhub_live_members.joined_at is null;
    if found then insert into public.fhub_live_history(session_id,member_id,action) values(room,actor,'joined'); end if;
    return to_jsonb(s);
  end if;
  if not exists (select 1 from public.fhub_live_members where session_id = room and member_id = actor and joined_at is not null)
    then raise sqlstate 'PT403' using message = 'Войдите в рабочую сессию'; end if;

  case operation
    when 'leave' then
      delete from public.fhub_live_presence where session_id=room and member_id=actor and client_id=(args->>'client')::uuid;
      if not exists (select 1 from public.fhub_live_presence where session_id=room and member_id=actor and updated_at > now()-interval '25 seconds') then
        update public.fhub_live_members set joined_at=null where session_id=room and member_id=actor;
        event := 'left';
      end if;
    when 'end' then
      if not manager or not editor then raise sqlstate 'PT403' using message = 'Требуются права управления'; end if;
      update public.fhub_live_sessions set ended_at=now() where id=room;
      delete from public.fhub_live_presence where session_id=room;
      event := 'ended';
    when 'invite' then
      if not manager or not editor then raise sqlstate 'PT403' using message = 'Требуются права управления'; end if;
      participant := (args->>'member')::uuid;
      insert into public.fhub_live_members(session_id,member_id,invited_by) values(room,participant,actor)
        on conflict (session_id,member_id) do update set invited_by=excluded.invited_by;
      event := 'invited';
      result := jsonb_build_object('member',participant);
    when 'presence' then
      delete from public.fhub_live_presence where session_id=room and updated_at < now()-interval '2 minutes';
      insert into public.fhub_live_presence(session_id,member_id,client_id,cursor_data)
        values(room,actor,(args->>'client')::uuid,args->'cursor')
        on conflict (session_id,member_id,client_id) do update set cursor_data=excluded.cursor_data,updated_at=now();
      return '{}'::jsonb;
    when 'open', 'add' then
      if operation='add' and not editor then raise sqlstate 'PT403' using message = 'Нет прав на редактирование'; end if;
      select * into d from public.fhub_live_documents where session_id=room and path=args->>'path' and not deleted;
      if found then
        if operation='add' then raise sqlstate 'PT409' using message = 'Такой путь уже существует'; end if;
        return to_jsonb(d);
      end if;
      if exists (select 1 from public.fhub_live_documents x where x.session_id=room and
          ((x.deleted and x.original_path=args->>'path') or (x.original_path=args->>'path' and x.original_path<>x.path)
          or (x.kind='file' and not x.deleted and (left(args->>'path',length(x.path)+1)=x.path||'/' or
            left(x.path,length(args->>'path')+1)=(args->>'path')||'/')))) then
        raise sqlstate 'PT409' using message = 'Путь удалён, перемещён или конфликтует с файлом';
      end if;
      if (select count(*) from public.fhub_live_documents where session_id=room) >= 300
        then raise sqlstate 'PT409' using message = 'Достигнут лимит файлов сессии'; end if;
      insert into public.fhub_live_documents(session_id,path,original_path,kind,state,original_text)
        values(room,args->>'path',case when operation='open' then args->>'path' end,
          args->>'kind',args->>'state',args->>'originalText') returning * into d;
      if operation='open' then return to_jsonb(d); end if;
      result := to_jsonb(d);
      event := 'added';
    when 'move', 'remove', 'append', 'compact' then
      if not editor then raise sqlstate 'PT403' using message = 'Нет прав на редактирование'; end if;
      select * into d from public.fhub_live_documents where id=(args->>'document')::uuid and session_id=room for update;
      if not found or d.deleted then raise sqlstate 'PT409' using message = 'Файл удалён или перемещён'; end if;
      if operation='append' then
        select version into next_version from public.fhub_live_batches where document_id=d.id and batch=(args->>'batch')::uuid;
        if found then return jsonb_build_object('version',next_version); end if;
      end if;
      requested_version := (args->>'version')::int;
      if requested_version is distinct from d.version or (operation in ('move','remove') and d.path is distinct from args->>'path')
        then raise sqlstate 'PT409' using message = 'Состояние изменилось. Обновите сессию и повторите'; end if;
      if operation='append' then
        if d.kind<>'file' or d.state is null then raise sqlstate 'PT400' using message = 'Файл не редактируется'; end if;
        next_version := d.version+1;
        insert into public.fhub_live_batches(document_id,batch,version) values(d.id,(args->>'batch')::uuid,next_version);
        update public.fhub_live_documents set version=next_version where id=d.id;
        if args ? 'state' then
          update public.fhub_live_documents set state=args->>'state',state_version=next_version where id=d.id;
          delete from public.fhub_live_updates where document_id=d.id;
        else
          insert into public.fhub_live_updates(document_id,version,payload) values(d.id,next_version,args->>'payload');
        end if;
        return jsonb_build_object('version',next_version);
      end if;
      if operation='compact' then
        update public.fhub_live_documents set state=args->>'state',state_version=d.version where id=d.id;
        delete from public.fhub_live_updates where document_id=d.id;
        return jsonb_build_object('version',d.version);
      end if;
      folder_path := d.path || '/';
      if operation='move' then
        destination := args->>'destination';
        if destination=d.path or left(destination,length(folder_path))=folder_path or exists (
          select 1 from public.fhub_live_documents x where x.session_id=room and not x.deleted and x.id<>d.id
            and (x.path=destination or left(x.path,length(destination)+1)=destination||'/' or
              (x.kind='file' and left(destination,length(x.path)+1)=x.path||'/'))
        ) then raise sqlstate 'PT409' using message = 'Новый путь уже занят или вложен в исходную папку'; end if;
        update public.fhub_live_documents set path=destination||substr(path,length(d.path)+1)
          where session_id=room and not deleted and (id=d.id or (d.kind='folder' and left(path,length(folder_path))=folder_path));
        result := jsonb_build_object('path',d.path,'destination',destination);
        event := 'moved';
      else
        update public.fhub_live_documents set deleted=true
          where session_id=room and not deleted and (id=d.id or (d.kind='folder' and left(path,length(folder_path))=folder_path));
        result := jsonb_build_object('path',d.path);
        event := 'removed';
      end if;
    when 'snapshot' then
      if not editor then raise sqlstate 'PT403' using message = 'Нет прав на редактирование'; end if;
      if (select count(*) from public.fhub_live_snapshots where session_id=room) >= 25 then
        raise sqlstate 'PT409' using message = 'Достигнут лимит снимков сессии';
      end if;
      insert into public.fhub_live_snapshots(session_id,member_id,contents)
        select room,actor,coalesce(jsonb_agg(to_jsonb(x)||jsonb_build_object('updates',(
          select coalesce(jsonb_agg(u.payload order by u.version),'[]'::jsonb) from public.fhub_live_updates u where u.document_id=x.id
        ))),'[]'::jsonb) from public.fhub_live_documents x where x.session_id=room and x.kind='file'
        returning jsonb_build_object('id',id,'created_at',created_at) into result;
      event := 'snapshot';
    when 'patch' then
      if not editor then raise sqlstate 'PT403' using message = 'Нет прав на редактирование'; end if;
      select * into d from public.fhub_live_documents where id=(args->>'document')::uuid and session_id=room and not deleted;
      if not found then raise sqlstate 'PT404' using message = 'Документ сессии не найден'; end if;
      result := jsonb_build_object('path',d.path,'version',d.version);
      event := 'patch';
    when 'published' then
      if not editor then raise sqlstate 'PT403' using message = 'Нет прав на редактирование'; end if;
      result := args->'publication';
      event := 'published';
    else raise sqlstate 'PT400' using message = 'Недопустимая операция FHub Live';
  end case;
  if event is not null then
    insert into public.fhub_live_history(session_id,member_id,action,details)
      values(room,actor,event,coalesce(case when operation='add' then jsonb_build_object('path',d.path) else result end,'{}'));
  end if;
  return coalesce(result,'{}');
end;
$$;
revoke all on function public.fhub_live_mutate(text,uuid,uuid,uuid,uuid,jsonb) from public,anon,authenticated;
grant execute on function public.fhub_live_mutate(text,uuid,uuid,uuid,uuid,jsonb) to service_role;
