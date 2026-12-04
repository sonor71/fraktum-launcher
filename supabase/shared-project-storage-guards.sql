-- Apply only after both FHub schema migrations on a shared project.
-- Already applied to the live shared project; do not reapply blindly.
create policy fhub_shared_read_guard on storage.objects as restrictive for select to authenticated using (bucket_id <> 'fhub-files' or exists (select 1 from public.fhub_versions v where v.object_key = name and v.status = 'ready'));
create policy fhub_shared_insert_guard on storage.objects as restrictive for insert to authenticated with check (bucket_id <> 'fhub-files' or fhub_private.can_upload_object(name));
create policy fhub_shared_anon_read_guard on storage.objects as restrictive for select to anon using (bucket_id <> 'fhub-files');
create policy fhub_shared_anon_insert_guard on storage.objects as restrictive for insert to anon with check (bucket_id <> 'fhub-files');
create policy fhub_shared_update_guard on storage.objects as restrictive for update to anon, authenticated using (bucket_id <> 'fhub-files') with check (bucket_id <> 'fhub-files');
create policy fhub_shared_delete_guard on storage.objects as restrictive for delete to anon, authenticated using (bucket_id <> 'fhub-files');
