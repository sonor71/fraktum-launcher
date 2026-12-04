create schema fhub_private;
revoke all on schema fhub_private from public, anon, authenticated;
grant usage on schema fhub_private to authenticated;

create type public.fhub_role as enum ('owner', 'admin', 'developer', 'observer');
create type public.fhub_kind as enum ('project', 'task', 'journal', 'document', 'model', 'prompt', 'github', 'folder', 'file', 'comment');

-- The ID is the verified Launcher Auth UUID, provisioned with the same ID in FHub Auth.
create table public.fhub_members (
  id uuid primary key,
  name text not null check (length(btrim(name)) between 1 and 100),
  role public.fhub_role not null,
  active boolean not null default true,
  last_seen timestamptz,
  created_at timestamptz not null default now()
);

create table public.fhub_entries (
  id uuid primary key default gen_random_uuid(),
  kind public.fhub_kind not null,
  project_id uuid references public.fhub_entries,
  parent_id uuid references public.fhub_entries,
  title text not null check (length(btrim(title)) between 1 and 180),
  body text not null default '' check (length(body) <= 100000),
  attrs jsonb not null default '{}' check (jsonb_typeof(attrs) = 'object' and octet_length(attrs::text) <= 120000),
  author uuid not null references public.fhub_members,
  updated_by uuid not null references public.fhub_members,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  revision integer not null default 1,
  removed boolean not null default false,
  check ((kind in ('project','model')) = (project_id is null))
);
create index fhub_entries_project on public.fhub_entries (project_id, kind);
create index fhub_entries_parent on public.fhub_entries (parent_id) where not removed;
create unique index fhub_unique_file_name on public.fhub_entries (project_id, parent_id, lower(title))
  nulls not distinct where kind in ('file','folder') and not removed;

create table public.fhub_project_members (
  project_id uuid not null references public.fhub_entries,
  member_id uuid not null references public.fhub_members,
  active boolean not null default true,
  primary key (project_id, member_id)
);
create index fhub_project_members_member on public.fhub_project_members (member_id, project_id) where active;

create table public.fhub_activity (
  id bigint generated always as identity primary key,
  project_id uuid references public.fhub_entries,
  entry_id uuid not null references public.fhub_entries,
  actor uuid not null references public.fhub_members,
  event text not null,
  detail jsonb not null,
  created_at timestamptz not null default now()
);
create index fhub_activity_entry on public.fhub_activity (entry_id, id desc);
create index fhub_activity_project on public.fhub_activity (project_id, id desc);

create table public.fhub_versions (
  id uuid primary key default gen_random_uuid(),
  entry_id uuid not null references public.fhub_entries,
  project_id uuid not null references public.fhub_entries,
  author uuid not null references public.fhub_members,
  source_id uuid references public.fhub_versions,
  object_key text not null,
  size_bytes integer not null check (size_bytes between 0 and 26214400),
  note text not null check (length(note) <= 2000),
  status text not null default 'pending' check (status in ('pending','ready')),
  created_at timestamptz not null default now(),
  ready_at timestamptz
);
create index fhub_versions_entry on public.fhub_versions (entry_id, ready_at desc);
create unique index fhub_versions_initial_object on public.fhub_versions (object_key) where source_id is null;

alter table public.fhub_members enable row level security;
alter table public.fhub_project_members enable row level security;
alter table public.fhub_entries enable row level security;
alter table public.fhub_activity enable row level security;
alter table public.fhub_versions enable row level security;
revoke all on public.fhub_members, public.fhub_project_members, public.fhub_entries, public.fhub_activity, public.fhub_versions from public, anon, authenticated;
grant select on public.fhub_members, public.fhub_project_members, public.fhub_entries, public.fhub_activity, public.fhub_versions to authenticated;
grant select on public.fhub_members to service_role;

create function fhub_private.role_of_me() returns public.fhub_role
language sql stable security definer set search_path = '' as $$
  select role from public.fhub_members where id = (select auth.uid()) and active
    and coalesce((auth.jwt()->>'is_anonymous')::boolean, false) = false;
$$;

create function fhub_private.can_read(project uuid) returns boolean
language sql stable security definer set search_path = '' as $$
  select coalesce((select fhub_private.role_of_me()) in ('owner', 'admin')
    or ((select fhub_private.role_of_me()) is not null and
      (project is null or exists (
        select from public.fhub_project_members where project_id = project
          and member_id = (select auth.uid()) and active
      ))), false);
$$;

create function fhub_private.can_write(project uuid) returns boolean
language sql stable security definer set search_path = '' as $$
  select coalesce(
    ((select fhub_private.role_of_me()) in ('owner','admin','developer'))
    and fhub_private.can_read(project)
    and (project is null or exists (
      select from public.fhub_entries where id = project and kind = 'project'
        and not removed and attrs->>'status' <> 'archived'
    )), false);
$$;

revoke all on all functions in schema fhub_private from public, anon, authenticated;
grant execute on function fhub_private.role_of_me(), fhub_private.can_read(uuid), fhub_private.can_write(uuid) to authenticated;

create policy fhub_directory on public.fhub_members for select to authenticated
  using ((select fhub_private.role_of_me()) is not null);
create policy fhub_project_roster on public.fhub_project_members for select to authenticated
  using (fhub_private.can_read(project_id)
    or (member_id = (select auth.uid()) and (select fhub_private.role_of_me()) is not null));
create policy fhub_entries_read on public.fhub_entries for select to authenticated
  using (fhub_private.can_read(case when kind = 'project' then id else project_id end));
create policy fhub_activity_read on public.fhub_activity for select to authenticated
  using (fhub_private.can_read(project_id));
create policy fhub_versions_read on public.fhub_versions for select to authenticated
  using (fhub_private.can_read(project_id) and (status = 'ready' or author = (select auth.uid())));

create function fhub_private.valid_filename(value text) returns boolean
language sql immutable set search_path = '' as $$
  select length(value) between 1 and 160 and value = btrim(value)
    and value !~ '[[:cntrl:]<>:"/|?*]' and strpos(value, chr(92)) = 0
    and right(value, 1) <> '.'
    and split_part(upper(value), '.', 1) !~ '^(CON|PRN|AUX|NUL|COM[1-9¹²³]|LPT[1-9¹²³])$';
$$;

-- Audit and relational invariants apply to every entry mutation.
create function fhub_private.validate_entry() returns trigger
language plpgsql set search_path = '' as $$
declare
  parent public.fhub_entries;
  link jsonb;
  linked uuid;
  allowed text[];
begin
  if new.project_id is not null then
    select * into parent from public.fhub_entries where id = new.project_id for share;
    if parent.kind is distinct from 'project'::public.fhub_kind or parent.removed then
      raise exception 'Некорректный проект';
    end if;
  end if;

  if new.parent_id is not null then
    select * into parent from public.fhub_entries where id = new.parent_id for update;
    if parent.project_id is distinct from new.project_id or parent.removed
      or not coalesce(case new.kind
        when 'folder' then parent.kind = 'folder'
        when 'file' then parent.kind = 'folder'
        when 'comment' then parent.kind in ('journal','task')
        when 'prompt' then parent.kind = 'task'
        else false end, false) then
      raise exception 'Некорректный родительский элемент';
    end if;
  elsif new.kind = 'comment' then
    raise exception 'Выберите материал для комментария';
  end if;

  if tg_op = 'UPDATE' then
    if row(new.id,new.kind,new.project_id,new.parent_id,new.author,new.created_at)
        is distinct from row(old.id,old.kind,old.project_id,old.parent_id,old.author,old.created_at) then
      raise exception 'Идентификаторы записи неизменяемы';
    end if;
    if new.removed and new.kind = 'folder' and exists (
      select from public.fhub_entries where parent_id = new.id and not removed
    ) then raise exception 'Сначала освободите папку'; end if;
    new.revision := old.revision + 1;
    new.updated_at := clock_timestamp();
  end if;

  if new.kind in ('folder','file') and not fhub_private.valid_filename(new.title) then
    raise exception 'Некорректное имя файла или папки';
  end if;

  allowed := case new.kind
    when 'project' then array['status','version','icon','build_url']
    when 'task' then array['status','priority','due','assignee','subtasks','model','prompt','criteria','attachments']
    when 'journal' then array['type','version','attachments']
    when 'document' then array['category','attachments']
    when 'model' then array['category','reasoning']
    when 'prompt' then array['category','result','model','reasoning']
    when 'github' then array['url']
    when 'file' then array['current_version']
    else array[]::text[] end;
  if new.attrs - allowed <> '{}'::jsonb then raise exception 'Недопустимые поля'; end if;

  if new.kind = 'project' then
    if coalesce(new.attrs->>'status','') not in ('planning','active','paused','archived')
      or coalesce(length(new.attrs->>'version'),0) > 40
      or coalesce(length(new.attrs->>'icon'),0) > 8
      or (coalesce(new.attrs->>'build_url','') <> '' and new.attrs->>'build_url' !~ '^https://[^[:space:]]{1,1000}$')
    then raise exception 'Некорректные данные проекта'; end if;
  elsif new.kind = 'task' then
    if coalesce(new.attrs->>'status','') not in ('planned','working','review','done')
      or coalesce(new.attrs->>'priority','') not in ('low','normal','high','urgent')
      or (coalesce(new.attrs->>'due','') <> '' and new.attrs->>'due' !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$')
      or jsonb_typeof(coalesce(new.attrs->'subtasks','[]')) <> 'array'
    then raise exception 'Некорректные данные задачи'; end if;
    if coalesce(new.attrs->>'due','') <> '' then perform (new.attrs->>'due')::date; end if;
    if jsonb_array_length(coalesce(new.attrs->'subtasks','[]')) > 100 or exists (
      select from jsonb_array_elements(coalesce(new.attrs->'subtasks','[]')) s
      where jsonb_typeof(s) <> 'object' or jsonb_typeof(s->'done') is distinct from 'boolean'
        or jsonb_typeof(s->'text') is distinct from 'string' or length(btrim(s->>'text')) not between 1 and 240
    ) then raise exception 'Некорректные подзадачи'; end if;
    if coalesce(new.attrs->>'assignee','') <> '' and not exists (
      select from public.fhub_members m where m.id = (new.attrs->>'assignee')::uuid and m.active and
        (m.role in ('owner','admin') or (m.role = 'developer' and exists (
          select from public.fhub_project_members p where p.member_id = m.id and p.project_id = new.project_id and p.active
        )))
    ) and (tg_op = 'INSERT' or new.attrs->>'assignee' is distinct from old.attrs->>'assignee')
    then raise exception 'У исполнителя нет прав на работу с проектом'; end if;
  elsif new.kind = 'journal' then
    if coalesce(new.attrs->>'type','') not in ('update','fix','feature','proposal','decision','issue','upcoming')
      or coalesce(length(new.attrs->>'version'),0) > 40 then raise exception 'Некорректные данные публикации'; end if;
  elsif new.kind = 'github' and coalesce(new.attrs->>'url','') !~ '^https://github[.]com/[A-Za-z0-9-]+/[A-Za-z0-9_.-]+/?$' then
    raise exception 'Укажите ссылку на репозиторий GitHub';
  end if;

  if new.attrs ? 'attachments' then
    if jsonb_typeof(new.attrs->'attachments') <> 'array' or jsonb_array_length(new.attrs->'attachments') > 30 then
      raise exception 'Допускается до 30 вложений';
    end if;
    for link in select value from jsonb_array_elements(new.attrs->'attachments') loop
      linked := (link #>> '{}')::uuid;
      if not exists (
        select from public.fhub_versions v where v.id = linked and v.project_id = new.project_id and v.status = 'ready'
      ) then raise exception 'Вложение недоступно'; end if;
    end loop;
  end if;
  if new.attrs ? 'current_version' and not exists (
    select from public.fhub_versions v where v.id = (new.attrs->>'current_version')::uuid
      and v.entry_id = new.id and v.status = 'ready'
  ) then raise exception 'Версия файла недоступна'; end if;
  return new;
end;
$$;

create trigger fhub_validate_entry before insert or update on public.fhub_entries
for each row execute function fhub_private.validate_entry();

create function fhub_private.audit_entry() returns trigger
language plpgsql set search_path = '' as $$
declare event_name text := 'changed';
begin
  if tg_op = 'INSERT' then
    event_name := 'created';
  elsif new.removed then
    event_name := 'removed';
  elsif new.kind = 'file' and new.attrs->>'current_version' is distinct from old.attrs->>'current_version' then
    event_name := case when exists (
      select from public.fhub_versions where id = (new.attrs->>'current_version')::uuid and source_id is not null
    ) then 'file_restored' else 'file_uploaded' end;
  end if;
  if new.kind = 'task' and new.attrs->>'status' = 'done'
      and (tg_op = 'INSERT' or (not new.removed and old.attrs->>'status' is distinct from 'done')) then
    event_name := 'task_done';
  end if;
  insert into public.fhub_activity(project_id, entry_id, actor, event, detail)
    values (coalesce(new.project_id, case when new.kind = 'project' then new.id end),
      new.id, new.updated_by, event_name, jsonb_build_object(
        'title', new.title, 'kind', new.kind, 'revision', new.revision,
        'body', case when new.kind in ('document','task','prompt','project','model') then new.body end,
        'attrs', case when new.kind in ('document','task','prompt','project','model') then new.attrs end,
        'version', case when new.kind = 'project' then new.attrs->>'version' else (
          select attrs->>'version' from public.fhub_entries where id = new.project_id
        ) end
      ));
  return new;
end;
$$;
create trigger fhub_audit_entry after insert or update on public.fhub_entries
for each row execute function fhub_private.audit_entry();

create function fhub_private.save_entry(
  entry_kind public.fhub_kind, entry_project uuid, entry_parent uuid, entry_title text,
  entry_body text, entry_attrs jsonb, entry_id uuid, expected_revision integer, remove_entry boolean
) returns public.fhub_entries language plpgsql security definer set search_path = '' as $$
declare
  actor uuid := auth.uid();
  actor_role public.fhub_role := fhub_private.role_of_me();
  result public.fhub_entries;
begin
  if entry_id is not null then
    select * into result from public.fhub_entries where id = entry_id and not removed for update;
    if not found or not fhub_private.can_read(coalesce(result.project_id, case when result.kind = 'project' then result.id end)) then
      raise exception 'Запись недоступна' using errcode = '42501';
    end if;
    entry_kind := result.kind;
    entry_project := result.project_id;
    entry_parent := result.parent_id;
  end if;
  if actor_role is null or (
    case when entry_kind = 'project' then actor_role not in ('owner','admin')
         else not fhub_private.can_write(entry_project) end
  ) then raise exception 'Недостаточно прав' using errcode = '42501'; end if;
  if (entry_kind = 'project' and remove_entry) or (entry_kind = 'file' and entry_id is null)
    or (entry_kind = 'comment' and entry_id is not null and result.author <> actor and actor_role not in ('owner','admin')) then
    raise exception 'Операция недоступна' using errcode = '42501';
  end if;
  if entry_id is null then
    insert into public.fhub_entries(kind,project_id,parent_id,title,body,attrs,author,updated_by)
      values(entry_kind,entry_project,entry_parent,btrim(entry_title),entry_body,entry_attrs,actor,actor)
      returning * into result;
  else
    if result.revision is distinct from expected_revision then
      raise exception 'Запись изменилась. Откройте актуальную версию и повторите действие' using errcode = '40001';
    end if;
    update public.fhub_entries set title = case when remove_entry then result.title else btrim(entry_title) end,
      body = case when remove_entry then result.body else entry_body end,
      attrs = case when remove_entry or entry_kind = 'file' then result.attrs else entry_attrs end,
      removed = remove_entry, updated_by = actor where id = entry_id returning * into result;
  end if;
  return result;
end;
$$;

create function fhub_private.set_member(member_id uuid, member_name text, member_role public.fhub_role, member_active boolean)
returns void language plpgsql security definer set search_path = '' as $$
declare actor_role public.fhub_role := fhub_private.role_of_me(); target public.fhub_role;
begin
  if actor_role is null or actor_role not in ('owner','admin') then raise exception 'Недостаточно прав' using errcode = '42501'; end if;
  perform pg_advisory_xact_lock(1723716012);
  select role into target from public.fhub_members where id = member_id;
  if (actor_role = 'admin' and (target in ('owner','admin') or member_role in ('owner','admin')))
     or (target = 'owner' and (member_role <> 'owner' or not member_active)
       and not exists (select from public.fhub_members where role = 'owner' and active and id <> member_id)) then
    raise exception 'Изменение этой роли недоступно' using errcode = '42501';
  end if;
  insert into public.fhub_members(id,name,role,active) values(member_id,btrim(member_name),member_role,member_active)
    on conflict (id) do update set name = excluded.name, role = excluded.role, active = excluded.active,
      last_seen = case when excluded.active then fhub_members.last_seen end;
end;
$$;

create function fhub_private.set_project_member(target_project uuid, target_member uuid, granted boolean)
returns void language plpgsql security definer set search_path = '' as $$
begin
  if not coalesce(fhub_private.role_of_me() in ('owner','admin'),false) then raise exception 'Недостаточно прав' using errcode = '42501'; end if;
  if not exists (select from public.fhub_entries where id = target_project and kind = 'project' and not removed)
     or not exists (select from public.fhub_members where id = target_member and role in ('developer','observer') and (active or not granted)) then
    raise exception 'Недоступный проект или участник';
  end if;
  insert into public.fhub_project_members(project_id,member_id,active) values(target_project,target_member,granted)
    on conflict (project_id,member_id) do update set active = excluded.active;
end;
$$;

create function fhub_private.touch() returns boolean language plpgsql security definer set search_path = '' as $$
begin
  if fhub_private.role_of_me() is null then return false; end if;
  update public.fhub_members set last_seen = now()
    where id = auth.uid() and (last_seen is null or last_seen < now() - interval '20 seconds');
  return true;
end;
$$;

create function fhub_private.reserve_file(
  target_project uuid, target_folder uuid, filename text, bytes integer, message text
) returns public.fhub_versions language plpgsql security definer set search_path = '' as $$
declare file_id uuid; reserved uuid := gen_random_uuid(); result public.fhub_versions;
begin
  if target_project is null or not fhub_private.can_write(target_project) then raise exception 'Недостаточно прав' using errcode = '42501'; end if;
  if not coalesce(fhub_private.valid_filename(filename),false) then raise exception 'Некорректное имя файла'; end if;
  perform pg_advisory_xact_lock(hashtextextended(target_project::text || coalesce(target_folder::text,'') || lower(filename), 0));
  select id into file_id from public.fhub_entries where project_id = target_project and kind = 'file' and not removed
    and parent_id is not distinct from target_folder and lower(title) = lower(filename) for update;
  if file_id is null then
    insert into public.fhub_entries(kind, project_id, parent_id, title, author, updated_by)
      values('file',target_project,target_folder,filename,auth.uid(),auth.uid()) returning id into file_id;
  end if;
  insert into public.fhub_versions(id,entry_id,project_id,author,object_key,size_bytes,note)
    values(reserved,file_id,target_project,auth.uid(),target_project::text || '/' || reserved::text,bytes,message)
    returning * into result;
  return result;
end;
$$;

create function fhub_private.finish_file(version_id uuid)
returns public.fhub_versions language plpgsql security definer set search_path = '' as $$
declare version public.fhub_versions; target public.fhub_entries;
begin
  select * into version from public.fhub_versions where id = version_id;
  if not found or version.author <> auth.uid() or not fhub_private.can_write(version.project_id) then
    raise exception 'Недостаточно прав' using errcode = '42501';
  end if;
  select * into target from public.fhub_entries where id = version.entry_id for update;
  if target.removed then raise exception 'Файл удалён'; end if;
  select * into version from public.fhub_versions where id = version_id for update;
  if version.status = 'ready' then return version; end if;
  if not exists (
    select from storage.objects where bucket_id = 'fhub-files' and name = version.object_key
      and (metadata->>'size')::bigint = version.size_bytes for update
  ) then raise exception 'Загруженный объект отсутствует или имеет неверный размер'; end if;
  update public.fhub_versions set status = 'ready', ready_at = clock_timestamp() where id = version_id returning * into version;
  update public.fhub_entries set attrs = jsonb_build_object('current_version',version_id), updated_by = auth.uid()
    where id = version.entry_id;
  return version;
end;
$$;

create function fhub_private.restore_file(version_id uuid)
returns public.fhub_versions language plpgsql security definer set search_path = '' as $$
declare version public.fhub_versions; target public.fhub_entries; result public.fhub_versions;
begin
  select * into version from public.fhub_versions where id = version_id and status = 'ready';
  if not found or not fhub_private.can_write(version.project_id) then raise exception 'Недостаточно прав' using errcode = '42501'; end if;
  select * into target from public.fhub_entries where id = version.entry_id for update;
  if target.removed then raise exception 'Файл удалён'; end if;
  if (target.attrs->>'current_version')::uuid = version_id then return version; end if;
  insert into public.fhub_versions(entry_id,project_id,author,source_id,object_key,size_bytes,note,status,ready_at)
    values(version.entry_id,version.project_id,auth.uid(),version_id,version.object_key,version.size_bytes,
      'Восстановление версии','ready',clock_timestamp()) returning * into result;
  update public.fhub_entries set attrs = jsonb_build_object('current_version',result.id), updated_by = auth.uid()
    where id = version.entry_id;
  return result;
end;
$$;

create function fhub_private.can_upload_object(object_name text)
returns boolean language sql stable security definer set search_path = '' as $$
  select exists (
    select from public.fhub_versions v join public.fhub_entries e on e.id = v.entry_id
      where v.object_key = object_name and v.status = 'pending' and v.author = (select auth.uid())
        and not e.removed and v.created_at > now() - interval '1 hour' and fhub_private.can_write(v.project_id)
  );
$$;

insert into storage.buckets(id, name, public, file_size_limit)
  values ('fhub-files','fhub-files',false,26214400);
create policy fhub_storage_read on storage.objects for select to authenticated using (
  bucket_id = 'fhub-files' and exists (
    select from public.fhub_versions where object_key = name and status = 'ready'
  )
);
create policy fhub_storage_insert on storage.objects for insert to authenticated with check (
  bucket_id = 'fhub-files' and fhub_private.can_upload_object(name)
);

-- Expose only invoker RPC wrappers. Privileged implementations are outside the Data API schema.
create function public.fhub_save_entry(
  entry_kind public.fhub_kind, entry_project uuid, entry_parent uuid, entry_title text,
  entry_body text, entry_attrs jsonb, entry_id uuid, expected_revision integer, remove_entry boolean
) returns public.fhub_entries language sql set search_path = '' as $$
  select * from fhub_private.save_entry(entry_kind,entry_project,entry_parent,entry_title,entry_body,entry_attrs,entry_id,expected_revision,remove_entry);
$$;
create function public.fhub_set_member(member_id uuid, member_name text, member_role public.fhub_role, member_active boolean)
returns void language sql set search_path = '' as $$
  select fhub_private.set_member(member_id,member_name,member_role,member_active);
$$;
create function public.fhub_set_project_member(target_project uuid, target_member uuid, granted boolean)
returns void language sql set search_path = '' as $$
  select fhub_private.set_project_member(target_project,target_member,granted);
$$;
create function public.fhub_touch() returns boolean language sql set search_path = '' as $$
  select fhub_private.touch();
$$;
create function public.fhub_reserve_file(target_project uuid, target_folder uuid, filename text, bytes integer, message text)
returns public.fhub_versions language sql set search_path = '' as $$
  select * from fhub_private.reserve_file(target_project,target_folder,filename,bytes,message);
$$;
create function public.fhub_finish_file(version_id uuid) returns public.fhub_versions language sql set search_path = '' as $$
  select * from fhub_private.finish_file(version_id);
$$;
create function public.fhub_restore_file(version_id uuid) returns public.fhub_versions language sql set search_path = '' as $$
  select * from fhub_private.restore_file(version_id);
$$;

revoke all on all functions in schema fhub_private from public, anon, authenticated;
grant execute on function
  fhub_private.role_of_me(), fhub_private.can_read(uuid), fhub_private.can_write(uuid),
  fhub_private.can_upload_object(text), fhub_private.touch(),
  fhub_private.save_entry(public.fhub_kind,uuid,uuid,text,text,jsonb,uuid,integer,boolean),
  fhub_private.set_member(uuid,text,public.fhub_role,boolean),
  fhub_private.set_project_member(uuid,uuid,boolean),
  fhub_private.reserve_file(uuid,uuid,text,integer,text),
  fhub_private.finish_file(uuid), fhub_private.restore_file(uuid)
to authenticated;

revoke all on function
  public.fhub_touch(), public.fhub_save_entry(public.fhub_kind,uuid,uuid,text,text,jsonb,uuid,integer,boolean),
  public.fhub_set_member(uuid,text,public.fhub_role,boolean),
  public.fhub_set_project_member(uuid,uuid,boolean),
  public.fhub_reserve_file(uuid,uuid,text,integer,text), public.fhub_finish_file(uuid), public.fhub_restore_file(uuid)
from public, anon, authenticated;
grant execute on function
  public.fhub_touch(), public.fhub_save_entry(public.fhub_kind,uuid,uuid,text,text,jsonb,uuid,integer,boolean),
  public.fhub_set_member(uuid,text,public.fhub_role,boolean),
  public.fhub_set_project_member(uuid,uuid,boolean),
  public.fhub_reserve_file(uuid,uuid,text,integer,text), public.fhub_finish_file(uuid), public.fhub_restore_file(uuid)
to authenticated;

alter publication supabase_realtime add table public.fhub_entries, public.fhub_members, public.fhub_project_members;
