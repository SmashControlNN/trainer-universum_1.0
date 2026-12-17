-- Run this once in Supabase SQL Editor after exporting a backup of app_catalogs.
-- The data copy is intentionally limited to the "universum" catalog.
begin;

create table if not exists public.app_catalog_groups (
  catalog_slug text not null references public.app_catalogs(slug) on delete cascade,
  id text not null,
  title text not null,
  sort_order integer,
  extra jsonb not null default '{}'::jsonb check (jsonb_typeof(extra) = 'object'),
  revision bigint not null default 1 check (revision > 0),
  updated_at timestamptz not null default now(),
  primary key (catalog_slug, id)
);

create table if not exists public.app_catalog_programs (
  catalog_slug text not null references public.app_catalogs(slug) on delete cascade,
  id text not null,
  code text not null default '',
  title text not null,
  group_id text,
  target_audience text not null default '',
  duration_total_hours numeric,
  duration_days numeric,
  format text not null default '',
  tags jsonb not null default '{"competencies":[],"tools":[],"audience_level":[]}'::jsonb,
  content jsonb not null default '{"summary":"","goals":[],"topics":[]}'::jsonb,
  materials jsonb not null default '[]'::jsonb,
  extra jsonb not null default '{}'::jsonb check (jsonb_typeof(extra) = 'object'),
  revision bigint not null default 1 check (revision > 0),
  updated_at timestamptz not null default now(),
  primary key (catalog_slug, id),
  foreign key (catalog_slug, group_id)
    references public.app_catalog_groups(catalog_slug, id),
  check (duration_total_hours is null or duration_total_hours > 0),
  check (duration_days is null or duration_days > 0),
  check (jsonb_typeof(tags) = 'object'),
  check (jsonb_typeof(content) = 'object'),
  check (jsonb_typeof(materials) = 'array')
);

create index if not exists app_catalog_programs_group_idx
  on public.app_catalog_programs(catalog_slug, group_id);
create index if not exists app_catalog_programs_title_idx
  on public.app_catalog_programs(catalog_slug, title);
create index if not exists app_catalog_groups_order_idx
  on public.app_catalog_groups(catalog_slug, sort_order, id);

alter table public.app_catalog_groups enable row level security;
alter table public.app_catalog_programs enable row level security;

revoke all on table public.app_catalog_groups from public, anon, authenticated;
revoke all on table public.app_catalog_programs from public, anon, authenticated;
grant usage on schema public to anon, authenticated;
grant select, insert, update, delete
  on table public.app_catalog_groups to anon, authenticated;
grant select, insert, update, delete
  on table public.app_catalog_programs to anon, authenticated;

drop policy if exists "Anyone can read catalog groups" on public.app_catalog_groups;
create policy "Anyone can read catalog groups"
  on public.app_catalog_groups for select to anon, authenticated using (true);
drop policy if exists "Anyone can create catalog groups" on public.app_catalog_groups;
create policy "Anyone can create catalog groups"
  on public.app_catalog_groups for insert to anon, authenticated with check (true);
drop policy if exists "Anyone can update catalog groups" on public.app_catalog_groups;
create policy "Anyone can update catalog groups"
  on public.app_catalog_groups for update to anon, authenticated using (true) with check (true);
drop policy if exists "Anyone can delete catalog groups" on public.app_catalog_groups;
create policy "Anyone can delete catalog groups"
  on public.app_catalog_groups for delete to anon, authenticated using (true);

drop policy if exists "Anyone can read catalog programs" on public.app_catalog_programs;
create policy "Anyone can read catalog programs"
  on public.app_catalog_programs for select to anon, authenticated using (true);
drop policy if exists "Anyone can create catalog programs" on public.app_catalog_programs;
create policy "Anyone can create catalog programs"
  on public.app_catalog_programs for insert to anon, authenticated with check (true);
drop policy if exists "Anyone can update catalog programs" on public.app_catalog_programs;
create policy "Anyone can update catalog programs"
  on public.app_catalog_programs for update to anon, authenticated using (true) with check (true);
drop policy if exists "Anyone can delete catalog programs" on public.app_catalog_programs;
create policy "Anyone can delete catalog programs"
  on public.app_catalog_programs for delete to anon, authenticated using (true);

do $$
begin
  if not exists (
    select 1
    from public.app_catalogs
    where slug = 'universum'
      and jsonb_typeof(data->'groups') = 'array'
      and jsonb_typeof(data->'programs') = 'array'
  ) then
    raise exception 'Catalog universum is missing or does not contain groups/programs arrays.';
  end if;

  if exists (
    select 1
    from public.app_catalogs c
    cross join lateral jsonb_array_elements(c.data->'groups') g(value)
    where c.slug = 'universum'
      and (
        jsonb_typeof(g.value->'id') is distinct from 'string'
        or jsonb_typeof(g.value->'title') is distinct from 'string'
        or coalesce(g.value->>'id', '') = ''
        or coalesce(g.value->>'title', '') = ''
      )
  ) then
    raise exception 'Catalog universum contains a group without id or title.';
  end if;

  if exists (
    select 1
    from public.app_catalogs c
    cross join lateral jsonb_array_elements(c.data->'groups') g(value)
    where c.slug = 'universum'
      and g.value ? 'order'
      and (
        jsonb_typeof(g.value->'order') is distinct from 'number'
        or coalesce(g.value->>'order', '') !~ '^-?[0-9]+$'
      )
  ) then
    raise exception 'Catalog universum contains a non-integer group order.';
  end if;

  if exists (
    select g.value->>'id'
    from public.app_catalogs c
    cross join lateral jsonb_array_elements(c.data->'groups') g(value)
    where c.slug = 'universum'
    group by g.value->>'id'
    having count(*) > 1
  ) then
    raise exception 'Catalog universum contains duplicate group ids.';
  end if;

  if exists (
    select 1
    from public.app_catalogs c
    cross join lateral jsonb_array_elements(c.data->'programs') p(value)
    where c.slug = 'universum'
      and (
        jsonb_typeof(p.value->'id') is distinct from 'string'
        or jsonb_typeof(p.value->'title') is distinct from 'string'
        or coalesce(p.value->>'id', '') = ''
        or coalesce(p.value->>'title', '') = ''
        or (
          p.value ? 'group_id'
          and jsonb_typeof(p.value->'group_id') not in ('string', 'null')
        )
        or (nullif(p.value->>'group_id', '') is not null and not exists (
          select 1
          from jsonb_array_elements(c.data->'groups') g(value)
          where g.value->>'id' = p.value->>'group_id'
        ))
      )
  ) then
    raise exception 'Catalog universum contains a program with a missing id/title or unknown group_id.';
  end if;

  if exists (
    select p.value->>'id'
    from public.app_catalogs c
    cross join lateral jsonb_array_elements(c.data->'programs') p(value)
    where c.slug = 'universum'
    group by p.value->>'id'
    having count(*) > 1
  ) then
    raise exception 'Catalog universum contains duplicate program ids.';
  end if;

  if exists (
    select 1
    from public.app_catalogs c
    cross join lateral jsonb_array_elements(c.data->'programs') p(value)
    where c.slug = 'universum'
      and jsonb_typeof(p.value->'materials') is distinct from 'array'
  ) then
    raise exception 'Catalog universum contains a program with invalid materials.';
  end if;

  if exists (
    select 1
    from public.app_catalogs c
    cross join lateral jsonb_array_elements(c.data->'programs') p(value)
    cross join lateral jsonb_array_elements(p.value->'materials') m(value)
    where c.slug = 'universum'
      and (
        jsonb_typeof(m.value) is distinct from 'object'
        or jsonb_typeof(m.value->'id') is distinct from 'string'
        or coalesce(m.value->>'id', '') = ''
      )
  ) then
    raise exception 'Catalog universum contains a material without an id.';
  end if;

  if exists (
    select 1
    from public.app_catalogs c
    cross join lateral jsonb_array_elements(c.data->'programs') p(value)
    where c.slug = 'universum'
      and (
        (p.value ? 'tags' and jsonb_typeof(p.value->'tags') not in ('object', 'null'))
        or (p.value ? 'content' and jsonb_typeof(p.value->'content') not in ('object', 'null'))
      )
  ) then
    raise exception 'Catalog universum contains invalid tags or content objects.';
  end if;

  if exists (
    select m.value->>'id'
    from public.app_catalogs c
    cross join lateral jsonb_array_elements(c.data->'programs') p(value)
    cross join lateral jsonb_array_elements(p.value->'materials') m(value)
    where c.slug = 'universum'
    group by m.value->>'id'
    having count(*) > 1
  ) then
    raise exception 'Catalog universum contains duplicate material ids.';
  end if;

  if exists (
    select 1
    from public.app_catalogs c
    cross join lateral jsonb_array_elements(c.data->'programs') p(value)
    where c.slug = 'universum'
      and p.value ? 'duration'
      and jsonb_typeof(p.value->'duration') is distinct from 'object'
  ) then
    raise exception 'Catalog universum contains an invalid duration object.';
  end if;

  if exists (
    select 1
    from public.app_catalogs c
    cross join lateral jsonb_array_elements(c.data->'programs') p(value)
    where c.slug = 'universum'
      and jsonb_typeof(p.value->'duration') = 'object'
      and (
        ((p.value->'duration') - array['total_hours', 'days']) <> '{}'::jsonb
        or not (
          jsonb_exists(p.value->'duration', 'total_hours')
          or jsonb_exists(p.value->'duration', 'days')
        )
        or (
          jsonb_exists(p.value->'duration', 'total_hours')
          and (
            (
              jsonb_typeof(p.value->'duration'->'total_hours') is distinct from 'number'
              and jsonb_typeof(p.value->'duration'->'total_hours') is distinct from 'string'
            )
            or coalesce(
              case
                when (p.value->'duration'->>'total_hours') ~ '^[0-9]+(\.[0-9]+)?$'
                  then (p.value->'duration'->>'total_hours')::numeric > 0
                else false
              end,
              false
            ) = false
          )
        )
        or (
          jsonb_exists(p.value->'duration', 'days')
          and (
            (
              jsonb_typeof(p.value->'duration'->'days') is distinct from 'number'
              and jsonb_typeof(p.value->'duration'->'days') is distinct from 'string'
            )
            or coalesce(
              case
                when (p.value->'duration'->>'days') ~ '^[0-9]+(\.[0-9]+)?$'
                  then (p.value->'duration'->>'days')::numeric > 0
                else false
              end,
              false
            ) = false
          )
        )
      )
  ) then
    raise exception 'Catalog universum contains a non-positive or non-numeric duration value.';
  end if;
end;
$$;

insert into public.app_catalog_groups (catalog_slug, id, title, sort_order, extra)
select
  c.slug,
  g.value->>'id',
  g.value->>'title',
  case
    when coalesce(g.value->>'order', '') ~ '^-?[0-9]+$'
      then (g.value->>'order')::integer
    else null
  end,
  g.value - array['id', 'title', 'order']
from public.app_catalogs c
cross join lateral jsonb_array_elements(c.data->'groups') g(value)
where c.slug = 'universum'
on conflict (catalog_slug, id) do nothing;

insert into public.app_catalog_programs (
  catalog_slug,
  id,
  code,
  title,
  group_id,
  target_audience,
  duration_total_hours,
  duration_days,
  format,
  tags,
  content,
  materials,
  extra
)
select
  c.slug,
  p.value->>'id',
  coalesce(p.value->>'code', ''),
  p.value->>'title',
  nullif(p.value->>'group_id', ''),
  coalesce(p.value->>'target_audience', ''),
  case
    when jsonb_typeof(p.value->'duration'->'total_hours') in ('number', 'string')
      then (p.value->'duration'->>'total_hours')::numeric
    else null
  end,
  case
    when jsonb_typeof(p.value->'duration'->'days') in ('number', 'string')
      then (p.value->'duration'->>'days')::numeric
    else null
  end,
  coalesce(p.value->>'format', ''),
  case when jsonb_typeof(p.value->'tags') = 'object'
    then p.value->'tags'
    else '{"competencies":[],"tools":[],"audience_level":[]}'::jsonb
  end,
  case when jsonb_typeof(p.value->'content') = 'object'
    then p.value->'content'
    else '{"summary":"","goals":[],"topics":[]}'::jsonb
  end,
  case when jsonb_typeof(p.value->'materials') = 'array'
    then p.value->'materials'
    else '[]'::jsonb
  end,
  p.value - array[
    'id',
    'code',
    'title',
    'group_id',
    'target_audience',
    'duration',
    'format',
    'tags',
    'content',
    'materials'
  ]
from public.app_catalogs c
cross join lateral jsonb_array_elements(c.data->'programs') p(value)
where c.slug = 'universum'
on conflict (catalog_slug, id) do nothing;

commit;

select 'groups' as entity, count(*) as row_count
from public.app_catalog_groups
where catalog_slug = 'universum'
union all
select 'programs', count(*)
from public.app_catalog_programs
where catalog_slug = 'universum';
