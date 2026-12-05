create table public.fhub_comms_rooms (
  id uuid primary key default gen_random_uuid(),
  kind text not null check (kind in ('dm','group','channel','voice','live')),
  title text not null check (length(title) between 1 and 100),
  description text not null default '' check (length(description)<=500),
  icon text not null default '◆' check (icon in ('◆','💬','🛠','🎨','🎮','📚')),
  project_id uuid references public.fhub_entries(id),
  live_id uuid unique references public.fhub_live_sessions(id),
  direct_key text unique,
  owner_id uuid not null references public.fhub_members(id),
  position integer not null default 0,
  archived boolean not null default false,
  created_at timestamptz not null default now()
);
create index fhub_comms_project on public.fhub_comms_rooms(project_id) where not archived;
create table public.fhub_comms_members (
  room_id uuid not null references public.fhub_comms_rooms(id) on delete cascade,
  member_id uuid not null references public.fhub_members(id),
  admin boolean not null default false,
  primary key(room_id,member_id)
);
create index fhub_comms_member_lookup on public.fhub_comms_members(member_id,room_id);
create table public.fhub_comms_messages (
  id uuid primary key,
  seq bigint generated always as identity unique,
  room_id uuid not null references public.fhub_comms_rooms(id),
  author uuid not null references public.fhub_members(id),
  text text not null check (length(text)<=4000),
  reply uuid references public.fhub_comms_messages(id),
  reference uuid references public.fhub_entries(id),
  pinned boolean not null default false,
  removed boolean not null default false,
  created_at timestamptz not null default now(),
  edited_at timestamptz
);
create index fhub_comms_message_room on public.fhub_comms_messages(room_id,seq desc);
create index fhub_comms_message_text on public.fhub_comms_messages using gin(to_tsvector('simple',text)) where not removed;
create table public.fhub_comms_reactions (
  message_id uuid not null references public.fhub_comms_messages(id) on delete cascade,
  member_id uuid not null references public.fhub_members(id),
  emoji text not null check (emoji in ('👍','❤️','🎉','👀','✅')),
  primary key(message_id,member_id,emoji)
);
create table public.fhub_comms_reads (
  room_id uuid not null references public.fhub_comms_rooms(id),
  member_id uuid not null references public.fhub_members(id),
  seen bigint not null default 0,
  mode text not null default 'all' check (mode in ('all','mentions','muted')),
  primary key(room_id,member_id)
);
create table public.fhub_comms_presence (
  member_id uuid primary key references public.fhub_members(id),
  status text not null default 'online' check (status in ('online','away','dnd')),
  typing_room uuid references public.fhub_comms_rooms(id),
  typing_at timestamptz,
  quiet boolean not null default false,
  private_notifications boolean not null default true
);
create table public.fhub_comms_attachments (
  id uuid primary key default gen_random_uuid(),
  room_id uuid not null references public.fhub_comms_rooms(id),
  author uuid not null references public.fhub_members(id),
  message_id uuid references public.fhub_comms_messages(id),
  name text not null check(length(name) between 1 and 180),
  bytes integer not null check(bytes between 1 and 10485760),
  created_at timestamptz not null default now()
);
create index fhub_comms_attachments_room on public.fhub_comms_attachments(room_id, message_id);
create table public.fhub_comms_calls (
  id uuid primary key default gen_random_uuid(),
  room_id uuid not null references public.fhub_comms_rooms(id),
  creator uuid not null references public.fhub_members(id),
  started_at timestamptz not null default now(),
  ended_at timestamptz
);
create unique index fhub_comms_active_call on public.fhub_comms_calls(room_id) where ended_at is null;
create table public.fhub_comms_call_members (
  call_id uuid not null references public.fhub_comms_calls(id) on delete cascade,
  member_id uuid not null references public.fhub_members(id),
  device uuid not null,
  heartbeat timestamptz not null default now(),
  media jsonb not null default '{}',
  primary key(call_id,member_id)
);
create table public.fhub_comms_declined (
  call_id uuid not null references public.fhub_comms_calls(id) on delete cascade,
  member_id uuid not null references public.fhub_members(id),
  primary key(call_id,member_id)
);
create table public.fhub_comms_signals (
  id bigint generated always as identity primary key,
  call_id uuid not null references public.fhub_comms_calls(id) on delete cascade,
  sender uuid not null references public.fhub_members(id),
  recipient uuid not null references public.fhub_members(id),
  device uuid not null,
  target_device uuid not null,
  payload jsonb not null check (octet_length(payload::text)<=24000),
  created_at timestamptz not null default now()
);
create index fhub_comms_signal_receiver on public.fhub_comms_signals(call_id,recipient,id);
create table public.fhub_comms_attempts (
  member_id uuid not null references public.fhub_members(id),
  kind text not null,
  window_at timestamptz not null,
  attempts integer not null,
  primary key(member_id,kind)
);
create table public.fhub_comms_wake (
  recipient uuid not null references public.fhub_members(id),
  room_id uuid not null references public.fhub_comms_rooms(id) on delete cascade,
  reason text not null,
  updated_at timestamptz not null default now(),
  author uuid,
  primary key(recipient,room_id)
);
do $$
declare tab text;
begin
  foreach tab in array array['rooms','members','messages','reads','reactions','presence','attachments','calls',
    'call_members','declined','signals','attempts','wake'] loop
    execute format('alter table public.fhub_comms_%I enable row level security',tab);
    execute format('revoke all on public.fhub_comms_%I from public,anon,authenticated',tab);
  end loop;
end
$$;

create function fhub_private.comms_access(rid uuid, actor uuid) returns boolean language sql stable security definer set search_path=''
as $$
  select exists (
    select 1 from public.fhub_comms_rooms r join public.fhub_members u on u.id=actor and u.active
    where r.id=rid and not r.archived and case when r.project_id is null then exists (
      select 1 from public.fhub_comms_members m where m.room_id=r.id and m.member_id=actor
    ) else (
      (u.role in ('owner','admin') or exists (
        select 1 from public.fhub_project_members pp where pp.project_id=r.project_id and pp.member_id=actor and pp.active
      )) and exists (select 1 from public.fhub_entries e where e.id=r.project_id and e.kind='project' and not e.removed)
      and (r.live_id is null or exists (
        select 1 from public.fhub_live_sessions s join public.fhub_live_members lm on lm.session_id=s.id
        where s.id=r.live_id and s.ended_at is null and lm.member_id=actor and lm.joined_at is not null
      ))
    ) end
  );
$$;

-- Policies use the current subject only, including after project or room revocation.
create function fhub_private.comms_can_access(rid uuid) returns boolean language sql stable security definer set search_path=''
as $$ select fhub_private.comms_access(rid,auth.uid()); $$;
revoke all on function fhub_private.comms_access(uuid,uuid), fhub_private.comms_can_access(uuid) from public,anon,authenticated;
grant execute on function fhub_private.comms_can_access(uuid) to authenticated;
grant select on public.fhub_comms_wake to authenticated;
create policy fhub_comms_wake_recipient on public.fhub_comms_wake for select to authenticated
  using (recipient=(select auth.uid()) and fhub_private.comms_can_access(room_id));
alter publication supabase_realtime add table public.fhub_comms_wake;

insert into storage.buckets(id,name,public,file_size_limit)
values ('fhub-comms','fhub-comms',false,10485760) on conflict (id) do nothing;
create function fhub_private.comms_object(object_name text, writing boolean) returns boolean
language sql stable security definer set search_path=''
as $$
  select exists (
    select 1 from public.fhub_comms_attachments a
    where object_name=a.room_id::text||'/'||a.author::text||'/'||a.id::text
      and fhub_private.comms_access(a.room_id,auth.uid())
      and case when writing then a.author=auth.uid() and a.message_id is null and a.created_at>now()-interval '30 minutes'
        else a.message_id is not null and exists (select 1 from public.fhub_comms_messages m where m.id=a.message_id and not m.removed) end
  );
$$;
revoke all on function fhub_private.comms_object(text,boolean) from public,anon,authenticated;
grant execute on function fhub_private.comms_object(text,boolean) to authenticated;
-- Restrictive policies fence the new bucket even when other apps share this Supabase.
create policy fhub_comms_storage_read on storage.objects for select to authenticated
  using (bucket_id='fhub-comms' and fhub_private.comms_object(name,false));
create policy fhub_comms_storage_write on storage.objects for insert to authenticated
  with check (bucket_id='fhub-comms' and fhub_private.comms_object(name,true));
create policy fhub_comms_storage_read_fence on storage.objects as restrictive for select to public
  using (bucket_id<>'fhub-comms' or fhub_private.comms_object(name,false));
create policy fhub_comms_storage_write_fence on storage.objects as restrictive for insert to public
  with check (bucket_id<>'fhub-comms' or fhub_private.comms_object(name,true));
create policy fhub_comms_storage_update_fence on storage.objects as restrictive for update to public
  using (bucket_id<>'fhub-comms') with check (bucket_id<>'fhub-comms');
create policy fhub_comms_storage_delete_fence on storage.objects as restrictive for delete to public using (bucket_id<>'fhub-comms');

create function fhub_private.comms_ping(rid uuid, why text, who uuid, target uuid default null) returns void
language sql volatile security invoker set search_path=''
as $$
  insert into public.fhub_comms_wake(recipient,room_id,reason,author,updated_at)
  select m.id,rid,why,who,clock_timestamp() from public.fhub_members m
    where m.id<>who and (target is null or m.id=target) and fhub_private.comms_access(rid,m.id)
  order by m.id on conflict(recipient,room_id) do update set reason=excluded.reason,author=excluded.author,
    updated_at=excluded.updated_at;
$$;
revoke all on function fhub_private.comms_ping(uuid,text,uuid,uuid) from public,anon,authenticated;

create function fhub_private.comms_limit(actor uuid, label text, max_count integer) returns void language plpgsql
security invoker set search_path='' as $$
declare hits int;
begin
  insert into public.fhub_comms_attempts values(actor,label,date_trunc('minute',clock_timestamp()),1)
  on conflict(member_id,kind) do update set
    attempts=case when public.fhub_comms_attempts.window_at=excluded.window_at then public.fhub_comms_attempts.attempts+1 else 1 end,
    window_at=excluded.window_at
  returning attempts into hits;
  if hits > max_count then raise sqlstate 'PT429' using message='Слишком много действий, подождите минуту'; end if;
end
$$;
revoke all on function fhub_private.comms_limit(uuid,text,integer) from public,anon,authenticated;

create function fhub_private.comms_action(op text,a jsonb) returns jsonb language plpgsql security definer set search_path='' as $$
declare
  me uuid:=auth.uid();
  rid uuid:=(a->>'room')::uuid;
  pid uuid:=(a->>'project')::uuid;
  lid uuid:=(a->>'live')::uuid;
  mid uuid:=(a->>'message')::uuid;
  actor uuid:=(a->>'member')::uuid;
  ref_id uuid:=(a->>'reference')::uuid;
  cid uuid:=(a->>'call')::uuid;
  device_id uuid:=(a->>'device')::uuid;
  rec public.fhub_comms_rooms;
  message_row public.fhub_comms_messages;
  call_row public.fhub_comms_calls;
  role_name text;
  name_value text;
  room_kind text;
  txt text;
  response jsonb;
  admin_room boolean;
  seat public.fhub_comms_call_members;
  peer public.fhub_comms_call_members;
  file_row public.fhub_comms_attachments;
  file_ids uuid[];
  poll_after bigint;
begin
  select role into role_name from public.fhub_members where id=me and active;
  if not found then raise sqlstate 'PT403' using message='Доступ к FHub отозван'; end if;
  if jsonb_typeof(a)<>'object' or octet_length(a::text)>27500 then raise sqlstate 'PT400' using message='Недопустимый запрос'; end if;

  if op='list' then
    return jsonb_build_object(
      'rooms',(select coalesce(jsonb_agg(to_jsonb(t)),'[]') from (
        select r.id,r.kind,r.title,r.description,r.project_id,r.live_id,r.owner_id,r.position,r.icon,
        case when r.kind='dm' then (select m.member_id from public.fhub_comms_members m where m.room_id=r.id and m.member_id<>me limit 1) end as peer,
        coalesce(rd.mode,'all') as mode,
        (select count(*) from (select 1 from public.fhub_comms_messages m where m.room_id=r.id and m.seq>coalesce(rd.seen,0)
          and not m.removed and m.author<>me limit 100) q) as unread
        from public.fhub_comms_rooms r left join public.fhub_comms_reads rd on rd.room_id=r.id and rd.member_id=me
        where fhub_private.comms_access(r.id,me) order by r.position,r.created_at desc limit 200
      ) t),
      'incoming',(select coalesce(jsonb_agg(to_jsonb(t)),'[]') from (
        select c.id,c.room_id,c.creator,c.started_at,
        exists(select 1 from public.fhub_comms_wake w where w.room_id=c.room_id and w.recipient=me and w.reason='callInvite' and w.updated_at>=c.started_at) as invited
        from public.fhub_comms_calls c
        where c.ended_at is null and c.creator<>me and fhub_private.comms_access(c.room_id,me)
        and not exists (select 1 from public.fhub_comms_declined d where d.call_id=c.id and d.member_id=me)
        and exists(select 1 from public.fhub_comms_call_members cm where cm.call_id=c.id and cm.heartbeat>now()-interval '18 seconds')
        and (c.started_at>now()-interval '45 seconds' or exists (select 1 from public.fhub_comms_rooms r where r.id=c.room_id and r.kind='voice'))
        order by c.started_at desc limit 12
      ) t),
      'status',(select to_jsonb(p)-'typing_room'-'typing_at' from public.fhub_comms_presence p where p.member_id=me)
    );
  end if;
  if op='status' then
    insert into public.fhub_comms_presence(member_id,status,quiet,private_notifications)
      values(me,a->>'status',coalesce((a->>'quiet')::boolean,false),coalesce((a->>'private_notifications')::boolean,true))
    on conflict(member_id) do update set status=excluded.status,quiet=excluded.quiet,private_notifications=excluded.private_notifications;
    return '{}'::jsonb;
  end if;
  if op='search' then
    txt:=btrim(a->>'query');
    if length(txt) not between 2 and 100 then return '[]'::jsonb; end if;
    return (select coalesce(jsonb_agg(to_jsonb(q)),'[]') from (
      select m.id,m.room_id,m.seq,m.text,m.author,m.created_at from public.fhub_comms_messages m
      where (rid is null or m.room_id=rid) and not m.removed and fhub_private.comms_access(m.room_id,me)
      and to_tsvector('simple',m.text) @@ plainto_tsquery('simple',txt) order by m.seq desc limit 50
    ) q);
  end if;
  if op='create' then
    perform fhub_private.comms_limit(me,'create',12);
    room_kind:=a->>'kind';
    name_value:=btrim(a->>'title');
    if room_kind='dm' then
      if actor is null or actor=me or not exists(select 1 from public.fhub_members where id=actor and active)
        then raise sqlstate 'PT400' using message='Сотрудник недоступен'; end if;
      insert into public.fhub_comms_rooms(kind,title,direct_key,owner_id)
        values('dm','Личная переписка',least(me,actor)::text||':'||greatest(me,actor)::text,me)
        on conflict(direct_key) do update set direct_key=excluded.direct_key returning * into rec;
      insert into public.fhub_comms_members values(rec.id,me,false),(rec.id,actor,false) on conflict do nothing;
    elsif room_kind='group' then
      insert into public.fhub_comms_rooms(kind,title,description,owner_id,icon)
        values('group',name_value,coalesce(a->>'description',''),me,coalesce(a->>'icon','◆')) returning * into rec;
      insert into public.fhub_comms_members values(rec.id,me,true);
    elsif room_kind in ('channel','voice') then
      if pid is null or role_name not in ('owner','admin') or not fhub_private.can_write(pid)
        then raise sqlstate 'PT403' using message='Требуются права управления проектом'; end if;
      insert into public.fhub_comms_rooms(kind,title,description,project_id,owner_id)
        values(room_kind,name_value,coalesce(a->>'description',''),pid,me) returning * into rec;
    elsif room_kind='live' then
      if not exists (select 1 from public.fhub_live_sessions s join public.fhub_live_members lm on lm.session_id=s.id
        where s.id=lid and s.project_id=pid and s.ended_at is null and lm.member_id=me and lm.joined_at is not null)
        or not fhub_private.can_read(pid) then raise sqlstate 'PT403' using message='Войдите в сессию FHub Live'; end if;
      insert into public.fhub_comms_rooms(kind,title,project_id,live_id,owner_id)
        values('live','Рабочая сессия',pid,lid,me) on conflict(live_id) do update set live_id=excluded.live_id returning * into rec;
    else raise sqlstate 'PT400' using message='Некорректный тип переписки';
    end if;
    perform fhub_private.comms_ping(rec.id,'room',me);
    return to_jsonb(rec)-'direct_key';
  end if;
  select * into rec from public.fhub_comms_rooms where id=rid;
  if not found or not fhub_private.comms_access(rid,me) then raise sqlstate 'PT403' using message='Переписка недоступна'; end if;
  admin_room:=case when rec.project_id is not null then role_name in ('owner','admin')
    else rec.owner_id=me or exists(select 1 from public.fhub_comms_members where room_id=rid and member_id=me and admin) end;

  if op='members' then
    return (select coalesce(jsonb_agg(to_jsonb(t)),'[]') from (
      select m.id,m.name,m.last_seen,coalesce(p.status,'online') as status,
        (p.typing_room=rid and p.typing_at>now()-interval '6 seconds') as typing,
        (rd.seen) as last_read,
        exists(select 1 from public.fhub_comms_call_members cm join public.fhub_comms_calls c on c.id=cm.call_id
          where c.room_id=rid and c.ended_at is null and cm.member_id=m.id and cm.heartbeat>now()-interval '18 seconds') as in_call,
        exists(select 1 from public.fhub_comms_members cm where cm.room_id=rid and cm.member_id=m.id and cm.admin) as admin
      from public.fhub_members m left join public.fhub_comms_presence p on p.member_id=m.id
        left join public.fhub_comms_reads rd on rd.room_id=rid and rd.member_id=m.id
      where fhub_private.comms_access(rid,m.id) order by m.name limit 100
    ) t);
  end if;
  if op='history' then
    return (select coalesce(jsonb_agg(to_jsonb(t) order by t.seq),'[]') from (
      select m.id,m.seq,m.author,case when m.removed then '' else m.text end as text,m.reply,
        case when not m.removed and exists (select 1 from public.fhub_entries e where e.id=m.reference and not e.removed
          and fhub_private.can_read(coalesce(e.project_id,e.id))) then m.reference end as reference,
        m.pinned,m.removed,m.created_at,m.edited_at,
        (select coalesce(jsonb_agg(jsonb_build_object('emoji',re.emoji,'member',re.member_id)),'[]') from public.fhub_comms_reactions re where re.message_id=m.id and not m.removed) as reactions,
        (select coalesce(jsonb_agg(jsonb_build_object('id',f.id,'name',f.name,'bytes',f.bytes)),'[]') from public.fhub_comms_attachments f where f.message_id=m.id and not m.removed) as files
      from public.fhub_comms_messages m where m.room_id=rid and m.seq<coalesce((a->>'before')::bigint,9223372036854775807)
        and (not coalesce((a->>'pinned')::boolean,false) or (m.pinned and not m.removed))
      order by m.seq desc limit 45
    ) t);
  end if;
  if op='files' then
    return (select coalesce(jsonb_agg(to_jsonb(t)),'[]') from (
      select f.id,f.name,f.bytes,f.created_at from public.fhub_comms_attachments f join public.fhub_comms_messages m on m.id=f.message_id
       where f.room_id=rid and not m.removed order by f.created_at desc limit 50
    ) t);
  end if;
  if op='mark' then
    poll_after:=least(coalesce((a->>'seen')::bigint,0),coalesce((select max(seq) from public.fhub_comms_messages where room_id=rid),0));
    insert into public.fhub_comms_reads as r(room_id,member_id,seen,mode) values(rid,me,greatest(0,poll_after),coalesce(a->>'mode','all'))
    on conflict(room_id,member_id) do update set seen=greatest(r.seen,excluded.seen),mode=coalesce(a->>'mode',r.mode);
    return '{}'::jsonb;
  end if;
  if op='typing' then
    perform fhub_private.comms_limit(me,'typing',30);
    insert into public.fhub_comms_presence(member_id,typing_room,typing_at) values(me,rid,now())
    on conflict(member_id) do update set typing_room=rid,typing_at=now();
    perform fhub_private.comms_ping(rid,'typing',me);
    return '{}'::jsonb;
  end if;
  if op='manage' then
    if not admin_room or rec.kind not in ('group','channel','voice') then raise sqlstate 'PT403' using message='Требуются права управления'; end if;
    update public.fhub_comms_rooms set title=coalesce(nullif(btrim(a->>'title'),''),title),
      description=coalesce(a->>'description',description),icon=coalesce(a->>'icon',icon),position=coalesce((a->>'position')::int,position),
      archived=coalesce((a->>'archived')::boolean,archived) where id=rid;
    perform fhub_private.comms_ping(rid,'room',me);
    return '{}'::jsonb;
  end if;
  if op in ('invite','exclude','leave') then
    if rec.kind<>'group' then raise sqlstate 'PT400' using message='Действие доступно для групп'; end if;
    if op='leave' then actor:=me;
    elsif not admin_room or (coalesce((a->>'admin')::boolean,false) and rec.owner_id<>me)
      or (op='exclude' and rec.owner_id<>me and exists(select 1 from public.fhub_comms_members where room_id=rid and member_id=actor and admin))
      then raise sqlstate 'PT403' using message='Требуются права управления'; end if;
    if op='invite' then
      perform fhub_private.comms_limit(me,'invite',30);
      if not exists(select 1 from public.fhub_members where id=actor and active)
        or (select count(*) from public.fhub_comms_members where room_id=rid)>=40 then raise sqlstate 'PT400' using message='Участник недоступен или достигнут лимит группы'; end if;
      insert into public.fhub_comms_members values(rid,actor,coalesce((a->>'admin')::boolean,false)) on conflict(room_id,member_id)
        do update set admin=case when rec.owner_id=me and actor<>me then excluded.admin else public.fhub_comms_members.admin end;
      perform fhub_private.comms_ping(rid,'invite',me,actor);
    else
      if actor=rec.owner_id then raise sqlstate 'PT400' using message='Владелец может архивировать группу'; end if;
      delete from public.fhub_comms_members where room_id=rid and member_id=actor;
    end if;
    return '{}'::jsonb;
  end if;
  if op='reserve' then
    perform fhub_private.comms_limit(me,'upload',10);
    if rec.project_id is not null and not fhub_private.can_write(rec.project_id) then raise sqlstate 'PT403' using message='Нет прав на отправку файла'; end if;
    name_value:=a->>'name';
    if name_value in ('.','..') or name_value~'[\/[:cntrl:]]' or rec.kind='voice' then
      raise sqlstate 'PT400' using message='Недопустимое вложение'; end if;
    insert into public.fhub_comms_attachments(room_id,author,name,bytes)
      values(rid,me,name_value,(a->>'bytes')::int) returning * into file_row;
    return jsonb_build_object('id',file_row.id,'key',rid::text||'/'||me::text||'/'||file_row.id::text);
  end if;
  if op='download' then
    select f.* into file_row from public.fhub_comms_attachments f join public.fhub_comms_messages m on m.id=f.message_id
      where f.id=(a->>'file')::uuid and f.room_id=rid and not m.removed;
    if not found then raise sqlstate 'PT404' using message='Вложение недоступно'; end if;
    return jsonb_build_object('key',rid::text||'/'||file_row.author::text||'/'||file_row.id::text,'name',file_row.name,'bytes',file_row.bytes);
  end if;

  if op='send' then
    if rec.kind='voice' or (rec.project_id is not null and not fhub_private.can_write(rec.project_id))
      then raise sqlstate 'PT403' using message='Нет прав на отправку сообщений'; end if;
    select * into message_row from public.fhub_comms_messages where id=mid;
    if found then
      if message_row.author<>me or message_row.room_id<>rid then raise sqlstate 'PT409' using message='Конфликт идентификатора сообщения'; end if;
      return jsonb_build_object('id',mid,'seq',message_row.seq);
    end if;
    perform fhub_private.comms_limit(me,'send',45);
    txt:=btrim(coalesce(a->>'text',''));
    if a ? 'forward' then
      select m.text into txt from public.fhub_comms_messages m where m.id=(a->>'forward')::uuid and not m.removed and fhub_private.comms_access(m.room_id,me);
      if not found or txt='' then raise sqlstate 'PT403' using message='Исходное сообщение недоступно'; end if;
      ref_id:=null;
    end if;
    if ref_id is not null and not exists (select 1 from public.fhub_entries e where e.id=ref_id and not e.removed
      and e.kind in ('task','document') and fhub_private.can_read(e.project_id)) then raise sqlstate 'PT403' using message='Ссылка недоступна'; end if;
    if a->>'reply' is not null and not exists (select 1 from public.fhub_comms_messages m where m.id=(a->>'reply')::uuid and m.room_id=rid and not m.removed)
      then raise sqlstate 'PT400' using message='Ответ должен относиться к этой переписке'; end if;
    file_ids:=array(select value::uuid from jsonb_array_elements_text(coalesce(a->'files','[]')));
    if cardinality(file_ids)>5 or (txt='' and ref_id is null and cardinality(file_ids)=0)
      then raise sqlstate 'PT400' using message='Введите текст или добавьте вложение'; end if;
    insert into public.fhub_comms_messages(id,room_id,author,text,reply,reference)
      values(mid,rid,me,txt,(a->>'reply')::uuid,ref_id) on conflict(id) do nothing returning * into message_row;
    if not found then
      select * into message_row from public.fhub_comms_messages where id=mid;
      if message_row.author<>me or message_row.room_id<>rid then raise sqlstate 'PT409' using message='Конфликт идентификатора сообщения'; end if;
      return jsonb_build_object('id',mid,'seq',message_row.seq);
    end if;
    update public.fhub_comms_attachments f set message_id=mid where f.id=any(file_ids) and f.room_id=rid and f.author=me and f.message_id is null
      and exists(select 1 from storage.objects o where o.bucket_id='fhub-comms' and o.name=rid::text||'/'||me::text||'/'||f.id::text
        and o.metadata->>'size'=f.bytes::text);
    if cardinality(file_ids)<>(select count(*) from public.fhub_comms_attachments where message_id=mid)
      then raise sqlstate 'PT400' using message='Вложение ещё не загружено или недоступно'; end if;
    perform fhub_private.comms_ping(rid,case when rec.kind='dm' then 'direct' else 'message' end,me);
    update public.fhub_comms_wake w set reason='mention',updated_at=clock_timestamp()
      from public.fhub_members mentioned where w.room_id=rid and w.author=me and w.recipient=mentioned.id and
        strpos(lower(txt),'@'||lower(mentioned.name))>0 and w.updated_at>now()-interval '2 seconds';
    return jsonb_build_object('id',mid,'seq',message_row.seq);
  end if;
  if op in ('edit','delete','react','pin') then
    perform fhub_private.comms_limit(me,'engage',100);
    select * into message_row from public.fhub_comms_messages where id=mid and room_id=rid and not removed for update;
    if not found then raise sqlstate 'PT404' using message='Сообщение недоступно'; end if;
    if op in ('edit','delete') and message_row.author<>me then raise sqlstate 'PT403' using message='Изменять можно свои сообщения'; end if;
    if op='pin' and not (admin_room or rec.kind='dm')
      then raise sqlstate 'PT403' using message='Закреплять сообщения может администратор'; end if;
    if op='edit' then
      txt:=btrim(a->>'text');
      if txt='' then raise sqlstate 'PT400' using message='Введите текст сообщения'; end if;
      update public.fhub_comms_messages set text=txt,edited_at=now() where id=mid;
    elsif op='delete' then update public.fhub_comms_messages set removed=true,text='',reference=null,pinned=false where id=mid;
    elsif op='pin' then update public.fhub_comms_messages set pinned=not pinned where id=mid;
    else
      delete from public.fhub_comms_reactions where message_id=mid and member_id=me and emoji=a->>'emoji';
      if not found then insert into public.fhub_comms_reactions values(mid,me,a->>'emoji'); end if;
    end if;
    perform fhub_private.comms_ping(rid,'update',me);
    return '{}'::jsonb;
  end if;

  if op='start' then
    perform fhub_private.comms_limit(me,'calls',5);
    perform 1 from public.fhub_comms_rooms where id=rid for update;
    select * into call_row from public.fhub_comms_calls where room_id=rid and ended_at is null;
    if not found or not exists(select 1 from public.fhub_comms_call_members where call_id=call_row.id and heartbeat>now()-interval '18 seconds') then
      update public.fhub_comms_calls set ended_at=now() where id=call_row.id;
      insert into public.fhub_comms_calls(room_id,creator) values(rid,me) returning * into call_row;
      perform fhub_private.comms_ping(rid,'call',me);
    end if;
    cid:=call_row.id;
  end if;
  if op in ('start','join','decline','leaveCall','callState','signal','media','inviteCall') then
    select * into call_row from public.fhub_comms_calls where id=cid and room_id=rid and ended_at is null for update;
    if not found then raise sqlstate 'PT410' using message='Звонок завершён'; end if;
    if op='decline' then
      insert into public.fhub_comms_declined values(cid,me) on conflict do nothing;
      return '{}'::jsonb;
    end if;
    if device_id is null then raise sqlstate 'PT400' using message='Отсутствует устройство звонка'; end if;
    if op in ('start','join') then
      if op='join' and not exists(select 1 from public.fhub_comms_call_members where call_id=cid and heartbeat>now()-interval '18 seconds')
        then raise sqlstate 'PT410' using message='Звонок завершён'; end if;
      if (select count(*) from public.fhub_comms_call_members cm where cm.call_id=cid and cm.member_id<>me
        and cm.heartbeat>now()-interval '18 seconds' and fhub_private.comms_access(rid,cm.member_id))>=3
        then raise sqlstate 'PT409' using message='Звонок вмещает до трёх участников'; end if;
      insert into public.fhub_comms_call_members as cm(call_id,member_id,device) values(cid,me,device_id)
        on conflict(call_id,member_id) do update set device=excluded.device,heartbeat=now(),media='{}';
      delete from public.fhub_comms_declined where call_id=cid and member_id=me;
      return to_jsonb(call_row);
    end if;
    select * into seat from public.fhub_comms_call_members where call_id=cid and member_id=me and device=device_id;
    if not found or seat.heartbeat<now()-interval '18 seconds' then raise sqlstate 'PT410' using message='Подключение к звонку истекло'; end if;
    if op='media' then return '{}'::jsonb; end if;
    if op='inviteCall' then
      perform fhub_private.comms_limit(me,'callInvite',12);
      if actor is null or actor=me or not fhub_private.comms_access(rid,actor) then raise sqlstate 'PT403' using message='У сотрудника нет доступа к звонку'; end if;
      delete from public.fhub_comms_declined where call_id=cid and member_id=actor;
      perform fhub_private.comms_ping(rid,'callInvite',me,actor);
      return '{}'::jsonb;
    end if;
    if op='leaveCall' then
      delete from public.fhub_comms_call_members where call_id=cid and member_id=me and device=device_id;
      insert into public.fhub_comms_declined values(cid,me) on conflict do nothing;
      if not exists(select 1 from public.fhub_comms_call_members cm where cm.call_id=cid and cm.heartbeat>now()-interval '18 seconds'
        and fhub_private.comms_access(rid,cm.member_id)) then update public.fhub_comms_calls set ended_at=now() where id=cid; end if;
      perform fhub_private.comms_ping(rid,'call',me);
      return '{}'::jsonb;
    end if;
    if op='signal' then
      perform fhub_private.comms_limit(me,'signal',210);
      select * into peer from public.fhub_comms_call_members cm where cm.call_id=cid and cm.member_id=actor
        and device=(a->>'peer')::uuid and heartbeat>now()-interval '18 seconds';
      if not found or actor=me or not fhub_private.comms_access(rid,actor)
        then raise sqlstate 'PT403' using message='Собеседник больше не подключён'; end if;
      if coalesce(a->'payload'->>'kind','') not in ('offer','answer','candidate') then raise sqlstate 'PT400' using message='Сигнал недопустим'; end if;
      insert into public.fhub_comms_signals(call_id,sender,recipient,device,target_device,payload) values(cid,me,actor,device_id,peer.device,a->'payload');
      perform fhub_private.comms_ping(rid,'signal',me,actor);
      return '{}'::jsonb;
    end if;
    update public.fhub_comms_call_members set heartbeat=now(),media=jsonb_build_object('mic',coalesce((a->'media'->>'mic')::boolean,false),
      'camera',coalesce((a->'media'->>'camera')::boolean,false),'screen',coalesce((a->'media'->>'screen')::boolean,false),
      'deaf',coalesce((a->'media'->>'deaf')::boolean,false),'speaking',coalesce((a->'media'->>'speaking')::boolean,false))
      where call_id=cid and member_id=me and device=device_id;
    delete from public.fhub_comms_signals where call_id=cid and created_at<now()-interval '2 minutes';
    return jsonb_build_object(
      'peers',(select coalesce(jsonb_agg(to_jsonb(cm)-'heartbeat'), '[]') from public.fhub_comms_call_members cm
        where cm.call_id=cid and cm.heartbeat>now()-interval '18 seconds' and fhub_private.comms_access(rid,cm.member_id)),
      'signals',(select coalesce(jsonb_agg(to_jsonb(q) order by q.id),'[]') from (
        select s.id,s.sender,s.device,s.payload from public.fhub_comms_signals s where s.call_id=cid and s.recipient=me
          and s.target_device=device_id and s.id>coalesce((a->>'after')::bigint,0)
          and fhub_private.comms_access(rid,s.sender)
        order by s.id limit 100
      ) q));
  end if;
  raise sqlstate 'PT400' using message='Неизвестная операция общения';
end
$$;

create function public.fhub_comms(op text,args jsonb default '{}') returns jsonb language sql security invoker set search_path=''
as $$ select fhub_private.comms_action(op,args); $$;
revoke all on function public.fhub_comms(text,jsonb), fhub_private.comms_action(text,jsonb) from public,anon,authenticated;
grant execute on function public.fhub_comms(text,jsonb), fhub_private.comms_action(text,jsonb) to authenticated;
