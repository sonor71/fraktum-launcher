-- Additive upgrade for existing FHub installations.

create function fhub_private.validate_collaboration(entry public.fhub_entries) returns void
language plpgsql set search_path = '' as $$
declare field_name text;
begin
  foreach field_name in array array['mentions','dependencies','documents'] loop
    if not (entry.attrs ? field_name) then continue; end if;
    if jsonb_typeof(entry.attrs->field_name) <> 'array' or jsonb_array_length(entry.attrs->field_name) > 30 then
      raise exception 'Допускается до 30 связанных записей';
    end if;
    if field_name = 'mentions' then
      if exists (select from jsonb_array_elements_text(entry.attrs->field_name) x(id)
        where not exists (select from public.fhub_members where id = x.id::uuid)) then
        raise exception 'Участник не найден';
      end if;
      continue;
    end if;
    if exists (
      select from jsonb_array_elements_text(entry.attrs->field_name) x(id)
      where x.id::uuid = entry.id or not exists (
        select from public.fhub_entries e where e.id = x.id::uuid
          and e.project_id = entry.project_id
          and e.kind = case field_name when 'dependencies' then 'task'::public.fhub_kind else 'document'::public.fhub_kind end
      )
    ) then raise exception 'Связанные записи должны принадлежать этому проекту'; end if;
  end loop;

  if entry.kind = 'task' then
    if entry.attrs ? 'archived' and (jsonb_typeof(entry.attrs->'archived') <> 'boolean' or
      (entry.attrs->>'archived' = 'true' and entry.attrs->>'status' <> 'done')) then
      raise exception 'В архив можно перенести только завершённую задачу';
    end if;
    if length(coalesce(entry.attrs->>'blocked_reason','')) > 1000 or length(coalesce(entry.attrs->>'reasoning','')) > 120 then
      raise exception 'Причина блокировки или уровень рассуждений слишком длинные';
    end if;
    if entry.attrs ? 'dependencies' then
      -- A contending writer retries with a fresh transaction snapshot.
      if not pg_try_advisory_xact_lock(hashtextextended('fhub-dependencies:' || entry.project_id::text, 0)) then
        raise exception 'Зависимости проекта изменяются. Повторите сохранение' using errcode = '40001';
      end if;
      if exists (
        with recursive linked(id) as (
          select value::uuid from jsonb_array_elements_text(entry.attrs->'dependencies')
          union
          select child.value::uuid from linked join public.fhub_entries e on e.id = linked.id
            cross join lateral jsonb_array_elements_text(coalesce(e.attrs->'dependencies','[]')) child
            where e.project_id = entry.project_id and e.kind = 'task'
        ) select from linked where linked.id = entry.id
      ) then raise exception 'Зависимости образуют цикл'; end if;
    end if;
  elsif entry.kind = 'journal' and entry.attrs ? 'task_id' and not exists (
    select from public.fhub_entries where id = (entry.attrs->>'task_id')::uuid and kind = 'task' and project_id = entry.project_id
  ) then raise exception 'Задача недоступна'; end if;
end;
$$;
revoke all on function fhub_private.validate_collaboration(public.fhub_entries) from public;

create table public.fhub_notifications (
  id uuid primary key default gen_random_uuid(),
  recipient uuid not null references public.fhub_members,
  project_id uuid references public.fhub_entries,
  entry_id uuid references public.fhub_entries,
  kind text not null,
  created_at timestamptz not null default now(),
  read_at timestamptz
);
create index fhub_notifications_inbox on public.fhub_notifications (recipient, created_at desc, id);
alter table public.fhub_notifications enable row level security;
revoke all on public.fhub_notifications from public, anon, authenticated;
grant select, update(read_at) on public.fhub_notifications to authenticated;
create policy fhub_notifications_read on public.fhub_notifications for select to authenticated
  using (recipient = (select auth.uid()) and fhub_private.can_read(project_id));
create policy fhub_notifications_mark on public.fhub_notifications for update to authenticated
  using (recipient = (select auth.uid()) and fhub_private.can_read(project_id))
  with check (recipient = (select auth.uid()) and fhub_private.can_read(project_id));

create function fhub_private.notify_people(project uuid, entry uuid, notification text, actor uuid, recipients uuid[] default null)
returns void language sql set search_path = '' as $$
  insert into public.fhub_notifications(recipient, project_id, entry_id, kind)
  select m.id, project, entry, notification
  from public.fhub_members m
  where m.active and m.id is distinct from actor and (recipients is null or m.id = any(recipients))
    and (project is null or m.role in ('owner', 'admin') or exists (
      select from public.fhub_project_members g where g.project_id = project and g.member_id = m.id and g.active
    ));
$$;

create function fhub_private.notify_entry() returns trigger
language plpgsql set search_path = '' as $$
declare
  previous jsonb := case when tg_op = 'UPDATE' then old.attrs else '{}'::jsonb end;
  assignee uuid := nullif(new.attrs->>'assignee','')::uuid;
  author uuid := new.author;
  target uuid := new.id;
  mentions uuid[];
begin
  if new.removed or new.project_id is null or new.kind not in ('task','comment','file','journal') then return new; end if;
  if new.kind = 'task' then
    if assignee is not null and new.attrs->>'assignee' is distinct from previous->>'assignee' then
      perform fhub_private.notify_people(new.project_id, target, 'task_assigned', new.updated_by, array[assignee]);
    end if;
    if tg_op = 'UPDATE' and coalesce(new.attrs->>'due','') <> coalesce(previous->>'due','') then
      perform fhub_private.notify_people(new.project_id, target, 'task_due', new.updated_by, array[assignee, author]);
    end if;
    if tg_op = 'UPDATE' and new.attrs->>'status' is distinct from previous->>'status' then
      perform fhub_private.notify_people(new.project_id, target, 'task_status', new.updated_by, array[assignee, author]);
    end if;
  elsif new.kind = 'comment' then
    target := new.parent_id;
    if tg_op = 'INSERT' then
      select e.author, nullif(e.attrs->>'assignee','')::uuid into author, assignee from public.fhub_entries e
        where e.id = target and e.kind = 'task';
      if found then
        perform fhub_private.notify_people(new.project_id, target, 'task_comment', new.updated_by, array[assignee, author]);
      end if;
    end if;
  elsif new.kind = 'file' and new.attrs->>'current_version' is distinct from previous->>'current_version' then
    perform fhub_private.notify_people(new.project_id, target, 'file_version', new.updated_by);
  elsif new.kind = 'journal' and new.attrs->>'type' = 'decision' and previous->>'type' is distinct from 'decision' then
    perform fhub_private.notify_people(new.project_id, target, 'decision', new.updated_by);
  end if;
  select array(select value::uuid from jsonb_array_elements_text(coalesce(new.attrs->'mentions','[]'))
    except select value::uuid from jsonb_array_elements_text(coalesce(previous->'mentions','[]'))) into mentions;
  if cardinality(mentions) > 0 then
    perform fhub_private.notify_people(new.project_id, target, 'mention', new.updated_by, mentions);
  end if;
  return new;
end;
$$;

create function fhub_private.notify_grant() returns trigger
language plpgsql set search_path = '' as $$
begin
  if tg_op = 'UPDATE' and old.active = new.active then return new; end if;
  if new.active then
    perform fhub_private.notify_people(new.project_id, new.project_id, 'project_invite', auth.uid(), array[new.member_id]);
  else
    perform fhub_private.notify_people(null, null, 'access_changed', null, array[new.member_id]);
  end if;
  return new;
end;
$$;

create function fhub_private.notify_role() returns trigger
language plpgsql set search_path = '' as $$
begin
  if old.role is distinct from new.role or old.active is distinct from new.active then
    insert into public.fhub_notifications(recipient, kind) values(new.id, 'access_changed');
  end if;
  return new;
end;
$$;

revoke all on function fhub_private.notify_people(uuid,uuid,text,uuid,uuid[]),
  fhub_private.notify_entry(), fhub_private.notify_grant(), fhub_private.notify_role() from public;
create trigger fhub_notify_entry after insert or update on public.fhub_entries
for each row execute function fhub_private.notify_entry();
create trigger fhub_notify_grant after insert or update on public.fhub_project_members
for each row execute function fhub_private.notify_grant();
create trigger fhub_notify_role after update of role, active on public.fhub_members
for each row execute function fhub_private.notify_role();
alter publication supabase_realtime add table public.fhub_notifications;

create function public.fhub_mark_notifications(target uuid default null) returns void
language sql set search_path = '' as $$
  update public.fhub_notifications set read_at = clock_timestamp()
    where recipient = (select auth.uid()) and read_at is null and (target is null or id = target);
$$;
revoke all on function public.fhub_mark_notifications(uuid) from public, anon;
grant execute on function public.fhub_mark_notifications(uuid) to authenticated;

create function public.fhub_search(query text)
returns table(id uuid, kind text, title text, project_id uuid)
language sql stable set search_path = '' as $$
  with results as (
    select e.id, e.kind::text, e.title, e.project_id,
      row_number() over(partition by e.kind order by e.updated_at desc, e.id) position
    from public.fhub_entries e
    where length(btrim(query)) between 2 and 120 and not e.removed
      and e.kind in ('project','task','file','document','journal','prompt')
      and strpos(lower(concat_ws(' ',e.title,e.body,left(e.attrs->>'result',30000))),lower(btrim(query))) > 0
    union all
    select m.id, 'member', m.name, null::uuid, row_number() over(order by m.name,m.id)
    from public.fhub_members m where m.active and length(btrim(query)) between 2 and 120
      and strpos(lower(m.name),lower(btrim(query))) > 0
  )
  select id,kind,title,project_id from results where position <= 20 order by kind,position;
$$;
revoke all on function public.fhub_search(text) from public, anon;
grant execute on function public.fhub_search(text) to authenticated;

create function fhub_private.file_limit() returns integer
language sql stable security definer set search_path = '' as $$
  select least(coalesce((select file_size_limit from storage.buckets where id = 'fhub-files' and not public),0),26214400)::integer;
$$;
create function public.fhub_file_limit() returns integer
language sql stable set search_path = '' as $$
  select case when fhub_private.role_of_me() is not null then fhub_private.file_limit() end;
$$;
revoke all on function fhub_private.file_limit(), public.fhub_file_limit() from public, anon;
grant execute on function fhub_private.file_limit(), public.fhub_file_limit() to authenticated;

alter table public.fhub_versions add column version_no integer;
with numbered as (
  select id, row_number() over(partition by entry_id order by ready_at, id) as number
  from public.fhub_versions where status = 'ready'
)
update public.fhub_versions v set version_no = numbered.number from numbered where numbered.id = v.id;
create unique index fhub_version_number on public.fhub_versions(entry_id,version_no) where version_no is not null;
alter table public.fhub_versions drop constraint fhub_versions_status_check;
alter table public.fhub_versions add constraint fhub_versions_status_check check (status in ('pending','ready','purging'));

create function fhub_private.number_version() returns trigger
language plpgsql set search_path = '' as $$
begin
  if new.status = 'ready' and new.version_no is null then
    -- The file row is already locked by finish_file or restore_file.
    select coalesce(max(version_no),0)+1 into new.version_no from public.fhub_versions where entry_id = new.entry_id;
  end if;
  return new;
end;
$$;
revoke all on function fhub_private.number_version() from public;
create trigger fhub_version_number before insert or update of status on public.fhub_versions
  for each row execute function fhub_private.number_version();
create or replace function fhub_private.validate_entry() returns trigger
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
    when 'task' then array['status','priority','due','assignee','subtasks','model','prompt','criteria','attachments','mentions','dependencies','blocked_reason','archived','reasoning','documents']
    when 'journal' then array['type','version','attachments','task_id']
    when 'document' then array['category','attachments']
    when 'model' then array['category','reasoning']
    when 'prompt' then array['category','result','model','reasoning']
    when 'comment' then array['mentions']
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

  perform fhub_private.validate_collaboration(new);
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

create or replace function fhub_private.reserve_file(
  target_project uuid, target_folder uuid, filename text, bytes integer, message text
) returns public.fhub_versions language plpgsql security definer set search_path = '' as $$
declare file_id uuid; reserved uuid := gen_random_uuid(); result public.fhub_versions;
begin
  if target_project is null or not fhub_private.can_write(target_project) then raise exception 'Недостаточно прав' using errcode = '42501'; end if;
  if not coalesce(fhub_private.valid_filename(filename),false) then raise exception 'Некорректное имя файла'; end if;
  if bytes is null or bytes < 0 or bytes > fhub_private.file_limit() then
    raise exception 'Размер файла превышает действующий лимит';
  end if;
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

create or replace function fhub_private.finish_file(version_id uuid)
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
  if not found then raise exception 'Резервация загрузки больше недоступна'; end if;
  if version.status = 'ready' then return version; end if;
  if version.status <> 'pending' or version.created_at <= now() - interval '1 hour' then
    raise exception 'Резервация загрузки истекла';
  end if;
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


create function fhub_private.restore_deleted_file(target uuid, expected_revision integer) returns public.fhub_entries
language plpgsql security definer set search_path = '' as $$
declare file public.fhub_entries;
begin
  select * into file from public.fhub_entries where id = target and kind in ('file','folder') and removed for update;
  if not found or not fhub_private.can_write(file.project_id)
    or (file.author <> auth.uid() and fhub_private.role_of_me() not in ('owner','admin')) then
    raise exception 'Восстановление файла недоступно' using errcode = '42501';
  end if;
  if file.revision is distinct from expected_revision then
    raise exception 'Файл изменился. Обновите список' using errcode = '40001';
  end if;
  if file.kind = 'file' and not (file.attrs ? 'current_version') then raise exception 'У файла нет завершённых версий'; end if;
  if exists (select from public.fhub_entries where id = file.parent_id and removed) then
    raise exception 'Сначала восстановите родительскую папку';
  end if;
  update public.fhub_entries set removed = false, updated_by = auth.uid() where id = target returning * into file;
  return file;
exception when unique_violation then
  raise exception 'В папке уже есть файл с таким именем. Переименуйте его перед восстановлением';
end;
$$;
create function public.fhub_restore_deleted_file(target uuid, expected_revision integer) returns public.fhub_entries
language sql set search_path = '' as $$
  select * from fhub_private.restore_deleted_file(target, expected_revision);
$$;
revoke all on function fhub_private.restore_deleted_file(uuid,integer), public.fhub_restore_deleted_file(uuid,integer) from public, anon;
grant execute on function fhub_private.restore_deleted_file(uuid,integer), public.fhub_restore_deleted_file(uuid,integer) to authenticated;

create function fhub_private.save_codex_result(task uuid, result text) returns uuid
language plpgsql security definer set search_path = '' as $$
declare source public.fhub_entries; material public.fhub_entries;
begin
  select * into source from public.fhub_entries where id = task and kind = 'task' and not removed for update;
  if not found or not fhub_private.can_write(source.project_id) then
    raise exception 'Задача недоступна' using errcode = '42501';
  end if;
  if result is null or length(btrim(result)) not between 1 and 30000 then raise exception 'Допускается до 30 000 символов'; end if;
  material := fhub_private.save_entry('prompt',source.project_id,task,left('Codex · ' || source.title,180),'',
    jsonb_build_object('result',result,'category','Разработка функционала','model',source.attrs->>'model','reasoning',source.attrs->>'reasoning'),null,null,false);
  perform fhub_private.save_entry('journal',source.project_id,null,left('Результат Codex · ' || source.title,180),result,
    jsonb_build_object('type','update','task_id',task,'version',coalesce(
      (select attrs->>'version' from public.fhub_entries where id = source.project_id),'')),null,null,false);
  return material.id;
end;
$$;
create function public.fhub_save_codex_result(task uuid, result text) returns uuid
language sql set search_path = '' as $$
  select fhub_private.save_codex_result(task,result);
$$;
revoke all on function fhub_private.save_codex_result(uuid,text), public.fhub_save_codex_result(uuid,text) from public, anon;
grant execute on function fhub_private.save_codex_result(uuid,text), public.fhub_save_codex_result(uuid,text) to authenticated;

-- An operator-owned job leases stale reservations, then removes the object through Storage.
alter table public.fhub_versions add column cleanup_claimed_at timestamptz;
create function fhub_private.cleanup_claim()
returns table(id uuid, object_key text)
language sql security definer set search_path = '' as $$
  update public.fhub_versions v set status = 'purging', cleanup_claimed_at = clock_timestamp() where v.id in (
    select x.id from public.fhub_versions x where x.status in ('pending','purging')
      and x.created_at < now() - interval '2 hours' and x.source_id is null
      and (x.cleanup_claimed_at is null or x.cleanup_claimed_at < now() - interval '10 minutes')
      and auth.jwt()->>'role' = 'service_role'
      order by x.created_at limit 50 for update skip locked
  ) returning v.id,v.object_key;
$$;
create function fhub_private.cleanup_finish(target uuid) returns boolean
language plpgsql security definer set search_path = '' as $$
declare deleted_entry uuid;
begin
  if auth.jwt()->>'role' is distinct from 'service_role' then
    raise exception 'Недостаточно прав' using errcode = '42501';
  end if;
  select entry_id into deleted_entry from public.fhub_versions where id = target and status = 'purging';
  if not found then return false; end if;
  perform 1 from public.fhub_entries where id = deleted_entry for update;
  delete from public.fhub_versions v where v.id = target and v.status = 'purging'
    and not exists (select from storage.objects o where o.bucket_id = 'fhub-files' and o.name = v.object_key);
  if not found then return false; end if;
  -- Preserve the file's audit trail while removing the empty placeholder from the tree.
  update public.fhub_entries e set removed = true where e.id = deleted_entry and not e.removed
    and not (e.attrs ? 'current_version')
    and not exists (select from public.fhub_versions v where v.entry_id = e.id);
  return true;
end;
$$;
create function public.fhub_cleanup_claim() returns table(id uuid, object_key text)
language sql set search_path = '' as $$ select * from fhub_private.cleanup_claim(); $$;
create function public.fhub_cleanup_finish(target uuid) returns boolean
language sql set search_path = '' as $$ select fhub_private.cleanup_finish(target); $$;
revoke all on function fhub_private.cleanup_claim(), fhub_private.cleanup_finish(uuid),
  public.fhub_cleanup_claim(), public.fhub_cleanup_finish(uuid) from public, anon, authenticated;
grant usage on schema fhub_private to service_role;
grant execute on function fhub_private.cleanup_claim(), fhub_private.cleanup_finish(uuid),
  public.fhub_cleanup_claim(), public.fhub_cleanup_finish(uuid) to service_role;
