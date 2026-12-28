-- Run against disposable Supabase after applying the avatars migration.
begin;
set local role authenticated;
select set_config('request.jwt.claim.sub', '00000000-0000-4000-8000-000000000101', true);
insert into storage.objects(bucket_id, name) values ('avatars', '00000000-0000-4000-8000-000000000101/avatar.png');
update storage.objects set metadata = '{"tested": true}'
where bucket_id = 'avatars' and name = '00000000-0000-4000-8000-000000000101/avatar.png';
do $$
begin
  if not exists (
    select 1 from storage.objects where bucket_id = 'avatars'
      and name = '00000000-0000-4000-8000-000000000101/avatar.png'
      and metadata->>'tested' = 'true'
  ) then raise exception 'Owner could not update avatar'; end if;
  begin
    insert into storage.objects(bucket_id, name) values ('avatars', '00000000-0000-4000-8000-000000000102/avatar.png');
    raise exception 'Could write another account avatar';
  exception when insufficient_privilege then null;
  end;
  begin
    insert into storage.objects(bucket_id, name) values ('avatars', '00000000-0000-4000-8000-000000000101/avatar.svg');
    raise exception 'Could write unsupported image format';
  exception when insufficient_privilege then null;
  end;
end;
$$;
rollback;
