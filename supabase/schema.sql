create table if not exists public.app_catalogs (
  slug text primary key
    check (slug ~ '^[a-z0-9][a-z0-9_-]{0,62}$'),
  title text not null,
  data jsonb not null
    check (jsonb_typeof(data) = 'object'),
  revision bigint not null default 1
    check (revision > 0),
  updated_at timestamptz not null default now()
);

alter table public.app_catalogs enable row level security;

revoke all on table public.app_catalogs from public, anon, authenticated;
grant usage on schema public to anon, authenticated;
grant select on table public.app_catalogs to anon, authenticated;
grant insert, update on table public.app_catalogs to anon, authenticated;

drop policy if exists "Anyone can read catalogs" on public.app_catalogs;
create policy "Anyone can read catalogs"
  on public.app_catalogs
  for select
  to anon, authenticated
  using (true);

drop policy if exists "Anyone can create catalogs" on public.app_catalogs;
drop policy if exists "Authenticated users can create catalogs" on public.app_catalogs;
create policy "Anyone can create catalogs"
  on public.app_catalogs
  for insert
  to anon, authenticated
  with check (true);

drop policy if exists "Anyone can update catalogs" on public.app_catalogs;
drop policy if exists "Authenticated users can update catalogs" on public.app_catalogs;
create policy "Anyone can update catalogs"
  on public.app_catalogs
  for update
  to anon, authenticated
  using (true)
  with check (true);

drop policy if exists "Authenticated users can delete catalogs" on public.app_catalogs;

-- Миграция JSON-каталога: добавляет новые поля программ без перезаписи
-- уже заполненных значений.
update public.app_catalogs
set data = jsonb_set(
  data,
  '{programs}',
  coalesce(
    (
      select jsonb_agg(
        program || jsonb_build_object(
          'program_manager', coalesce(program->>'program_manager', ''),
          'lead_methodologist', coalesce(program->>'lead_methodologist', '')
        )
      )
      from jsonb_array_elements(coalesce(data->'programs', '[]'::jsonb)) as item(program)
    ),
    '[]'::jsonb
  ),
  true
)
where jsonb_typeof(data->'programs') = 'array';
