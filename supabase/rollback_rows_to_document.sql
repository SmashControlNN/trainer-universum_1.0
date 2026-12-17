-- Use only when switching the application back to document storage.
-- This rebuilds the legacy JSON document from the current row-based tables.
begin;

update public.app_catalogs c
set data = jsonb_build_object(
  'version', coalesce(c.data->'version', '"1.0"'::jsonb),
  'updated_at', to_jsonb(current_date::text),
  'groups', coalesce(
    (
      select jsonb_agg(
        coalesce(g.extra, '{}'::jsonb) ||
        (
          jsonb_build_object(
            'id', g.id,
            'title', g.title,
            'order', g.sort_order
          )
          - case when g.sort_order is null then 'order' else '__unused__' end
        )
        order by g.sort_order nulls last, g.id
      )
      from public.app_catalog_groups g
      where g.catalog_slug = c.slug
    ),
    '[]'::jsonb
  ),
  'programs', coalesce(
    (
      select jsonb_agg(
        coalesce(p.extra, '{}'::jsonb) ||
        (
          jsonb_build_object(
            'id', p.id,
            'code', p.code,
            'title', p.title,
            'group_id', p.group_id,
            'target_audience', p.target_audience,
            'duration',
              case
                when p.duration_total_hours is null and p.duration_days is null
                  then null
                else jsonb_strip_nulls(
                  jsonb_build_object(
                    'total_hours', p.duration_total_hours,
                    'days', p.duration_days
                  )
                )
              end,
            'format', p.format,
            'tags', p.tags,
            'content', p.content,
            'materials', p.materials
          )
          - case when p.group_id is null then 'group_id' else '__unused__' end
          - case
              when p.duration_total_hours is null and p.duration_days is null
                then 'duration'
              else '__unused__'
            end
        )
        order by p.title, p.id
      )
      from public.app_catalog_programs p
      where p.catalog_slug = c.slug
    ),
    '[]'::jsonb
  )
),
revision = c.revision + 1,
updated_at = now()
where c.slug = 'universum'
  and exists (
    select 1
    from public.app_catalog_programs p
    where p.catalog_slug = c.slug
    union all
    select 1
    from public.app_catalog_groups g
    where g.catalog_slug = c.slug
  );

commit;
