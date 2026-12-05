-- Private GitHub metadata is released only by the Edge function after both authorizations.
-- Existing Auth, workspace tables, and Storage policies are unchanged.
create table public.fhub_github_repositories (
  id uuid primary key default gen_random_uuid(),
  project_id uuid not null references public.fhub_entries(id),
  github_id text not null check (github_id ~ '^[1-9][0-9]{0,19}$'),
  primary_branch text check (length(primary_branch) between 1 and 250),
  active boolean not null default true,
  created_at timestamptz not null default now(),
  unique (project_id, github_id),
  unique (id, project_id)
);
create index fhub_github_repository_source on public.fhub_github_repositories(github_id) where active;

create table public.fhub_github_task_links (
  id uuid primary key default gen_random_uuid(),
  project_id uuid not null,
  repository_id uuid not null,
  task_id uuid not null references public.fhub_entries(id),
  kind text not null check (kind in ('repository','branch','file','commit','pull')),
  target text not null check (length(target) <= 1024),
  revision text not null default '' check (revision = '' or revision ~ '^[a-f0-9]{40}$'),
  created_at timestamptz not null default now(),
  foreign key (repository_id, project_id) references public.fhub_github_repositories(id, project_id),
  unique (task_id, repository_id, kind, target, revision)
);
create index fhub_github_links_repository on public.fhub_github_task_links(repository_id, project_id);

create table public.fhub_github_events (
  repository_id uuid not null references public.fhub_github_repositories(id),
  event_key text not null check (length(event_key) between 1 and 350),
  kind text not null check (kind in ('commit','branch','pull_open','pull_merged','updated','release')),
  target text not null check (length(target) <= 350),
  title text not null check (length(title) <= 400),
  actor text not null check (length(actor) <= 120),
  occurred_at timestamptz not null,
  primary key (repository_id, event_key)
);
create index fhub_github_events_recent on public.fhub_github_events(repository_id, occurred_at desc);

alter table public.fhub_github_repositories enable row level security;
alter table public.fhub_github_task_links enable row level security;
alter table public.fhub_github_events enable row level security;
revoke all on public.fhub_github_repositories, public.fhub_github_task_links, public.fhub_github_events
  from public, anon, authenticated;
grant select,insert,update on public.fhub_github_repositories, public.fhub_github_task_links, public.fhub_github_events
  to service_role;
grant delete on public.fhub_github_task_links to service_role;

-- Invoker RPC. Project visibility remains governed by the existing entry policy.
create function public.fhub_github_scope(project uuid)
returns table (can_write boolean) language sql stable set search_path = '' as $$
  select fhub_private.can_write(e.id)
  from public.fhub_entries e
  where e.id = project and e.kind = 'project' and not e.removed
    and fhub_private.can_read(e.id);
$$;
revoke all on function public.fhub_github_scope(uuid) from public, anon;
grant execute on function public.fhub_github_scope(uuid) to authenticated;
