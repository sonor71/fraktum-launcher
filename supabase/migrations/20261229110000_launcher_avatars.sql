insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('avatars', 'avatars', true, 5242880, array['image/png', 'image/jpeg', 'image/webp'])
on conflict (id) do nothing;

create policy fraktum_avatar_read on storage.objects for select to authenticated
using (bucket_id = 'avatars' and name ~ ('^' || (select auth.uid())::text || '/avatar[.](png|jpg|webp)$'));
create policy fraktum_avatar_insert on storage.objects for insert to authenticated
with check (bucket_id = 'avatars' and name ~ ('^' || (select auth.uid())::text || '/avatar[.](png|jpg|webp)$'));
create policy fraktum_avatar_update on storage.objects for update to authenticated
using (bucket_id = 'avatars' and name ~ ('^' || (select auth.uid())::text || '/avatar[.](png|jpg|webp)$'))
with check (bucket_id = 'avatars' and name ~ ('^' || (select auth.uid())::text || '/avatar[.](png|jpg|webp)$'));
