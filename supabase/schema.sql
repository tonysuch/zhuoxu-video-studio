-- 着序视频内部工具：共同编辑 + 每次修改自动生成不可覆盖的完整版本
-- 在 Supabase SQL Editor 中一次性执行。此文件不包含任何密钥。

create table if not exists public.zx_projects (
  id text primary key check (id ~ '^[a-z0-9-]{6,40}$'),
  title text not null check (char_length(title) between 1 and 80),
  state jsonb not null,
  version integer not null default 0 check (version >= 0),
  edit_key_hash text not null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table if not exists public.zx_versions (
  id bigint generated always as identity primary key,
  project_id text not null references public.zx_projects(id) on delete restrict,
  version integer not null check (version >= 0),
  state jsonb not null,
  actor text not null,
  action text not null,
  summary text not null,
  created_at timestamptz not null default now(),
  unique(project_id, version)
);

create index if not exists zx_versions_project_version_idx
  on public.zx_versions(project_id, version desc);

alter table public.zx_projects enable row level security;
alter table public.zx_versions enable row level security;

revoke all on table public.zx_projects from anon, authenticated;
revoke all on table public.zx_versions from anon, authenticated;
revoke all on sequence public.zx_versions_id_seq from anon, authenticated;

create or replace function public.zx_check_key(p_project_id text, p_edit_key text)
returns public.zx_projects
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  p public.zx_projects;
begin
  select * into p from public.zx_projects where id = p_project_id;
  if not found or p.edit_key_hash <> md5(coalesce(p_edit_key, '')) then
    raise exception using errcode = '28000', message = 'ZX_INVALID_KEY';
  end if;
  return p;
end;
$$;

create or replace function public.zx_create_project(
  p_project_id text,
  p_title text,
  p_edit_key text,
  p_actor text
)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  s jsonb;
  actor text := left(coalesce(nullif(btrim(p_actor), ''), '同事'), 40);
  title text := left(coalesce(nullif(btrim(p_title), ''), '未命名视频'), 80);
begin
  if p_project_id is null or p_project_id !~ '^[a-z0-9-]{6,40}$' then
    raise exception using errcode = '22023', message = 'ZX_BAD_PROJECT_ID';
  end if;
  if p_edit_key is null or char_length(p_edit_key) < 16 then
    raise exception using errcode = '22023', message = 'ZX_BAD_EDIT_KEY';
  end if;

  s := jsonb_build_object(
    'answers', '{}'::jsonb,
    'comments', '[]'::jsonb,
    'documents', '[]'::jsonb,
    'createdBy', actor
  );

  insert into public.zx_projects(id, title, state, version, edit_key_hash)
  values (p_project_id, title, s, 0, md5(p_edit_key));

  insert into public.zx_versions(project_id, version, state, actor, action, summary)
  values (p_project_id, 0, s, actor, 'create', '新建视频制作项目');

  return jsonb_build_object(
    'id', p_project_id,
    'title', title,
    'version', 0,
    'state', s,
    'updated_at', now()
  );
exception
  when unique_violation then
    raise exception using errcode = '23505', message = 'ZX_PROJECT_EXISTS';
end;
$$;

create or replace function public.zx_get_project(
  p_project_id text,
  p_edit_key text
)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  p public.zx_projects;
begin
  p := public.zx_check_key(p_project_id, p_edit_key);
  return jsonb_build_object(
    'id', p.id,
    'title', p.title,
    'version', p.version,
    'state', p.state,
    'updated_at', p.updated_at
  );
end;
$$;

create or replace function public.zx_apply(
  p_project_id text,
  p_edit_key text,
  p_actor text,
  p_action text,
  p_payload jsonb,
  p_summary text
)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  p public.zx_projects;
  s jsonb;
  v integer;
  actor text := left(coalesce(nullif(btrim(p_actor), ''), '同事'), 40);
  summary text := left(coalesce(nullif(btrim(p_summary), ''), '修改了制作流程'), 500);
  field_name text;
  new_value text;
  comment_id text;
  resolved_value boolean;
  c jsonb;
  next_comments jsonb := '[]'::jsonb;
  restored jsonb;
begin
  select * into p from public.zx_projects where id = p_project_id for update;
  if not found or p.edit_key_hash <> md5(coalesce(p_edit_key, '')) then
    raise exception using errcode = '28000', message = 'ZX_INVALID_KEY';
  end if;

  s := p.state;

  if p_action = 'set_answer' then
    field_name := p_payload->>'field';
    new_value := p_payload->>'value';
    if field_name not in ('style','script','materials','aiImages','keyShot','audio','output') then
      raise exception using errcode = '22023', message = 'ZX_BAD_FIELD';
    end if;
    if new_value is null or char_length(new_value) > 80 then
      raise exception using errcode = '22023', message = 'ZX_BAD_VALUE';
    end if;
    if coalesce(s->'answers'->>field_name, '') = new_value then
      return jsonb_build_object(
        'id', p.id, 'title', p.title, 'version', p.version,
        'state', p.state, 'updated_at', p.updated_at, 'unchanged', true
      );
    end if;
    s := jsonb_set(s, array['answers', field_name], to_jsonb(new_value), true);
    if not (s ? 'comments') then s := jsonb_set(s, '{comments}', '[]'::jsonb, true); end if;
    if not (s ? 'documents') then s := jsonb_set(s, '{documents}', '[]'::jsonb, true); end if;

  elsif p_action = 'add_comment' then
    comment_id := left(coalesce(p_payload->>'id',''), 80);
    if comment_id = '' or length(btrim(coalesce(p_payload->>'text',''))) = 0
       or char_length(p_payload->>'text') > 2000 then
      raise exception using errcode = '22023', message = 'ZX_BAD_COMMENT';
    end if;
    c := jsonb_build_object(
      'id', comment_id,
      'stepId', left(coalesce(p_payload->>'stepId','general'), 30),
      'stepName', left(coalesce(p_payload->>'stepName','总体意见'), 40),
      'author', actor,
      'text', btrim(p_payload->>'text'),
      'resolved', false,
      'created_at', now()
    );
    s := jsonb_set(s, '{comments}', coalesce(s->'comments','[]'::jsonb) || jsonb_build_array(c), true);

  elsif p_action = 'resolve_comment' then
    comment_id := p_payload->>'id';
    resolved_value := coalesce((p_payload->>'resolved')::boolean, true);
    if comment_id is null or comment_id = '' then
      raise exception using errcode = '22023', message = 'ZX_BAD_COMMENT_ID';
    end if;
    select coalesce(jsonb_agg(
      case when x->>'id' = comment_id
        then jsonb_set(x, '{resolved}', to_jsonb(resolved_value), true)
        else x end
      order by ord
    ), '[]'::jsonb)
    into next_comments
    from jsonb_array_elements(coalesce(s->'comments','[]'::jsonb)) with ordinality as t(x, ord);
    s := jsonb_set(s, '{comments}', next_comments, true);

  elsif p_action = 'restore' then
    restored := p_payload->'snapshot';
    if restored is null or jsonb_typeof(restored) <> 'object'
       or not (restored ? 'answers') or jsonb_typeof(restored->'answers') <> 'object' then
      raise exception using errcode = '22023', message = 'ZX_BAD_RESTORE';
    end if;
    s := restored;
    if not (s ? 'comments') then s := jsonb_set(s, '{comments}', '[]'::jsonb, true); end if;
    if not (s ? 'documents') then s := jsonb_set(s, '{documents}', '[]'::jsonb, true); end if;

  else
    raise exception using errcode = '22023', message = 'ZX_BAD_ACTION';
  end if;

  v := p.version + 1;
  update public.zx_projects
    set state = s, version = v, updated_at = now()
    where id = p.id;

  insert into public.zx_versions(project_id, version, state, actor, action, summary)
  values (p.id, v, s, actor, p_action, summary);

  return jsonb_build_object(
    'id', p.id,
    'title', p.title,
    'version', v,
    'state', s,
    'updated_at', now(),
    'unchanged', false
  );
end;
$$;

create or replace function public.zx_get_versions(
  p_project_id text,
  p_edit_key text,
  p_limit integer default 300
)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  p public.zx_projects;
  rows_json jsonb;
begin
  p := public.zx_check_key(p_project_id, p_edit_key);
  select coalesce(jsonb_agg(x), '[]'::jsonb) into rows_json
  from (
    select version, state, actor, action, summary, created_at
    from public.zx_versions
    where project_id = p_project_id
    order by version desc
    limit least(greatest(coalesce(p_limit,300),1),500)
  ) x;
  return jsonb_build_object('current_version', p.version, 'versions', rows_json);
end;
$$;

revoke all on function public.zx_check_key(text,text) from public, anon, authenticated;
revoke all on function public.zx_create_project(text,text,text,text) from public;
revoke all on function public.zx_get_project(text,text) from public;
revoke all on function public.zx_apply(text,text,text,text,jsonb,text) from public;
revoke all on function public.zx_get_versions(text,text,integer) from public;

grant execute on function public.zx_create_project(text,text,text,text) to anon, authenticated;
grant execute on function public.zx_get_project(text,text) to anon, authenticated;
grant execute on function public.zx_apply(text,text,text,text,jsonb,text) to anon, authenticated;
grant execute on function public.zx_get_versions(text,text,integer) to anon, authenticated;
