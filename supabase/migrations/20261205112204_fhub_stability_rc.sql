create or replace function public.fhub_search(query text)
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
    select p.id, 'memory', p.title, p.project_id,
      row_number() over(order by p.updated_at desc,p.id)
    from public.fhub_project_memory p where length(btrim(query)) between 2 and 120
      and strpos(lower(concat_ws(' ',p.title,p.category,p.body)),lower(btrim(query))) > 0
    union all
    select m.id, 'member', m.name, null::uuid, row_number() over(order by m.name,m.id)
    from public.fhub_members m where m.active and length(btrim(query)) between 2 and 120
      and strpos(lower(m.name),lower(btrim(query))) > 0
  )
  select id,kind,title,project_id from results where position <= 20 order by kind,position;
$$;
revoke all on function public.fhub_search(text) from public, anon;
grant execute on function public.fhub_search(text) to authenticated;
