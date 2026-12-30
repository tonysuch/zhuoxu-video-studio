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

-- 服装、人物、授权截图等图片按素材保存一次；历史版本只记录引用，不重复复制图片。
create table if not exists public.zx_assets (
  id text primary key check (id ~ '^[a-z0-9-]{8,80}$'),
  project_id text not null references public.zx_projects(id) on delete restrict,
  category text not null check (category in ('person','base_model','top','outerwear','bottom','shoes','accessory','bad_example','authorization','generated','back_wear')),
  label text not null default '',
  filename text not null,
  mime_type text not null check (mime_type in ('image/png','image/jpeg','image/webp')),
  size_bytes integer not null check (size_bytes > 0 and size_bytes <= 3145728),
  data bytea not null,
  uploaded_by text not null,
  created_at timestamptz not null default now(),
  retired_at timestamptz
);

create index if not exists zx_assets_project_idx on public.zx_assets(project_id, created_at);

-- 兼容已经在运行的项目：为素材表加入 AI 生成候选图类别。
alter table public.zx_assets drop constraint if exists zx_assets_category_check;
alter table public.zx_assets add constraint zx_assets_category_check
  check (category in ('person','base_model','top','outerwear','bottom','shoes','accessory','bad_example','authorization','generated','back_wear'));

alter table public.zx_projects enable row level security;
alter table public.zx_versions enable row level security;
alter table public.zx_assets enable row level security;

revoke all on table public.zx_projects from anon, authenticated;
revoke all on table public.zx_versions from anon, authenticated;
revoke all on table public.zx_assets from anon, authenticated;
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
    'selection', '{}'::jsonb,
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

  elsif p_action = 'select_asset' then
    field_name := p_payload->>'slot';
    comment_id := coalesce(p_payload->>'id', '');
    if field_name = 'outer' then
      new_value := 'outerwear';
    elsif field_name = 'inner' then
      new_value := 'top';
    elsif field_name = 'bottom' then
      new_value := 'bottom';
    elsif field_name = 'shoes' then
      new_value := 'shoes';
    elsif field_name = 'result' then
      new_value := 'generated';
    elsif field_name = 'model' then
      new_value := 'base_model';
    else
      raise exception using errcode = '22023', message = 'ZX_BAD_LOOK_SLOT';
    end if;
    if comment_id <> '' then
      select x into c
      from jsonb_array_elements(coalesce(s->'documents','[]'::jsonb)) as t(x)
      where x->>'id' = comment_id
        and not coalesce((x->>'retired')::boolean, false)
        and (x->>'category' = new_value or (field_name = 'result' and x->>'category' = 'back_wear'))
      limit 1;
      if c is null then
        raise exception using errcode = '22023', message = 'ZX_BAD_LOOK_ASSET';
      end if;
      if c->>'category' = 'back_wear'
         and coalesce(c->>'boundModelId', '') <> coalesce(s->'selection'->>'model', '') then
        raise exception using errcode = '22023', message = 'ZX_PLAN_B_MODEL_MISMATCH';
      end if;
    end if;
    s := jsonb_set(s, '{selection}', coalesce(s->'selection','{}'::jsonb), true);
    if coalesce(s->'selection'->>field_name, '') = comment_id then
      return jsonb_build_object('id', p.id, 'title', p.title, 'version', p.version, 'state', p.state, 'updated_at', p.updated_at, 'unchanged', true);
    end if;
    if comment_id = '' then
      s := jsonb_set(s, '{selection}', (s->'selection') - field_name, true);
    else
      s := jsonb_set(s, array['selection', field_name], to_jsonb(comment_id), true);
    end if;

  elsif p_action = 'retire_document' then
    comment_id := p_payload->>'id';
    if comment_id is null or comment_id = '' then
      raise exception using errcode = '22023', message = 'ZX_BAD_DOCUMENT_ID';
    end if;
    select coalesce(jsonb_agg(
      case when x->>'id' = comment_id
        then x || jsonb_build_object('retired', true, 'retiredBy', actor, 'retiredAt', now())
        else x end
      order by ord
    ), '[]'::jsonb)
    into next_comments
    from jsonb_array_elements(coalesce(s->'documents','[]'::jsonb)) with ordinality as t(x, ord);
    s := jsonb_set(s, '{documents}', next_comments, true);
    if s ? 'selection' then
      select coalesce(jsonb_object_agg(k, val), '{}'::jsonb) into c
      from jsonb_each_text(s->'selection') as e(k, val)
      where val <> comment_id;
      s := jsonb_set(s, '{selection}', coalesce(c, '{}'::jsonb), true);
    end if;
    update public.zx_assets set retired_at = now()
      where id = comment_id and project_id = p_project_id and retired_at is null;

  elsif p_action = 'rename_document' then
    comment_id := p_payload->>'id';
    new_value := left(btrim(coalesce(p_payload->>'label','')), 50);
    if comment_id is null or comment_id = '' or new_value = '' then
      raise exception using errcode = '22023', message = 'ZX_BAD_DOCUMENT_LABEL';
    end if;
    select coalesce(jsonb_agg(
      case when x->>'id' = comment_id
        then jsonb_set(x, '{label}', to_jsonb(new_value), true)
        else x end
      order by ord
    ), '[]'::jsonb)
    into next_comments
    from jsonb_array_elements(coalesce(s->'documents','[]'::jsonb)) with ordinality as t(x, ord);
    s := jsonb_set(s, '{documents}', next_comments, true);
    update public.zx_assets set label = new_value
      where id = comment_id and project_id = p_project_id;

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

create or replace function public.zx_upload_document(
  p_project_id text,
  p_edit_key text,
  p_actor text,
  p_document_id text,
  p_category text,
  p_label text,
  p_filename text,
  p_mime_type text,
  p_data_base64 text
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
  label text := left(coalesce(nullif(btrim(p_label), ''), '未命名素材'), 50);
  fname text := left(regexp_replace(coalesce(nullif(btrim(p_filename), ''), 'image'), E'[\\r\\n\\t]', ' ', 'g'), 120);
  decoded bytea;
  n integer;
  d jsonb;
  category_name text;
  next_number integer;
  simple_ext text;
  bound_model_id text;
  bound_model_label text;
begin
  select * into p from public.zx_projects where id = p_project_id for update;
  if not found or p.edit_key_hash <> md5(coalesce(p_edit_key, '')) then
    raise exception using errcode = '28000', message = 'ZX_INVALID_KEY';
  end if;
  if p_document_id is null or p_document_id !~ '^[a-z0-9-]{8,80}$' then
    raise exception using errcode = '22023', message = 'ZX_BAD_DOCUMENT_ID';
  end if;
  if p_category not in ('person','base_model','top','outerwear','bottom','shoes','accessory','bad_example','authorization','generated','back_wear') then
    raise exception using errcode = '22023', message = 'ZX_BAD_CATEGORY';
  end if;
  if p_mime_type not in ('image/png','image/jpeg','image/webp') then
    raise exception using errcode = '22023', message = 'ZX_BAD_FILE_TYPE';
  end if;
  if p_data_base64 is null or length(p_data_base64) > 4300000 then
    raise exception using errcode = '22023', message = 'ZX_FILE_TOO_LARGE';
  end if;

  decoded := decode(p_data_base64, 'base64');
  n := octet_length(decoded);
  if n <= 0 or n > 3145728 then
    raise exception using errcode = '22023', message = 'ZX_FILE_TOO_LARGE';
  end if;

  -- 第三步服装和鞋统一只显示连续数字，忽略用户填写的颜色、材质、款式或原始文件名。
  if p_category in ('outerwear','top','bottom','shoes','accessory') then
    select coalesce(max(case when a.label ~ '^[0-9]+$' then a.label::integer else 0 end), 0) + 1
      into next_number
      from public.zx_assets a
      where a.project_id = p_project_id
        and a.category in ('outerwear','top','bottom','shoes','accessory');
    label := next_number::text;
    simple_ext := case p_mime_type when 'image/png' then '.png' when 'image/webp' then '.webp' else '.jpg' end;
    fname := label || simple_ext;
  elsif p_category = 'bad_example' then
    select coalesce(max(case when a.label ~ '^F[0-9]+$' then substring(a.label from 2)::integer else 0 end), 0) + 1
      into next_number
      from public.zx_assets a
      where a.project_id = p_project_id
        and a.category = 'bad_example';
    label := 'F' || lpad(next_number::text, 2, '0');
    simple_ext := case p_mime_type when 'image/png' then '.png' when 'image/webp' then '.webp' else '.jpg' end;
    fname := label || simple_ext;
  elsif p_category = 'back_wear' then
    -- 方案B必须绑定第三步当前选定的自有基础模特，不能改用“人物参考”里的其他人像。
    select x->>'id', coalesce(nullif(x->>'label', ''), x->>'filename')
      into bound_model_id, bound_model_label
      from jsonb_array_elements(coalesce(p.state->'documents','[]'::jsonb)) as t(x)
      where x->>'id' = coalesce(p.state->'selection'->>'model', '')
        and x->>'category' = 'base_model'
        and not coalesce((x->>'retired')::boolean, false)
      limit 1;
    if bound_model_id is null or bound_model_id = '' then
      raise exception using errcode = '22023', message = 'ZX_BASE_MODEL_REQUIRED';
    end if;
    select coalesce(max(case when a.label ~ '^B[0-9]+$' then substring(a.label from 2)::integer else 0 end), 0) + 1
      into next_number
      from public.zx_assets a
      where a.project_id = p_project_id
        and a.category = 'back_wear';
    label := 'B' || lpad(next_number::text, 2, '0');
    simple_ext := case p_mime_type when 'image/png' then '.png' when 'image/webp' then '.webp' else '.jpg' end;
    fname := label || simple_ext;
  end if;

  insert into public.zx_assets(id, project_id, category, label, filename, mime_type, size_bytes, data, uploaded_by)
  values (p_document_id, p_project_id, p_category, label, fname, p_mime_type, n, decoded, actor);

  category_name := case p_category
    when 'person' then '人物参考'
    when 'top' then '上装／内搭'
    when 'outerwear' then '外套'
    when 'bottom' then '下装'
    when 'shoes' then '鞋'
    when 'accessory' then '配饰'
    when 'bad_example' then '反面教材'
    when 'generated' then 'AI生成候选图'
    when 'back_wear' then '反面穿衣效果图（方案B）'
    when 'base_model' then '基础模特（穿衣前）'
    else '授权记录'
  end;

  d := jsonb_build_object(
    'id', p_document_id,
    'category', p_category,
    'categoryName', category_name,
    'label', label,
    'filename', fname,
    'mimeType', p_mime_type,
    'sizeBytes', n,
    'uploadedBy', actor,
    'created_at', now(),
    'retired', false
  ) || case
    when p_category = 'generated' then jsonb_build_object('plan', 'A')
    when p_category = 'back_wear' then jsonb_build_object('plan', 'B', 'boundModelId', bound_model_id, 'boundModelLabel', bound_model_label)
    else '{}'::jsonb
  end;

  s := p.state;
  if not (s ? 'documents') then s := jsonb_set(s, '{documents}', '[]'::jsonb, true); end if;
  s := jsonb_set(s, '{documents}', coalesce(s->'documents','[]'::jsonb) || jsonb_build_array(d), true);
  v := p.version + 1;
  update public.zx_projects set state = s, version = v, updated_at = now() where id = p.id;
  insert into public.zx_versions(project_id, version, state, actor, action, summary)
  values (p.id, v, s, actor, 'add_document', '上传' || category_name || '素材：' || label);

  return jsonb_build_object(
    'id', p.id, 'title', p.title, 'version', v, 'state', s, 'updated_at', now(), 'unchanged', false
  );
exception
  when unique_violation then
    raise exception using errcode = '23505', message = 'ZX_DOCUMENT_EXISTS';
end;
$$;

create or replace function public.zx_get_document(
  p_project_id text,
  p_edit_key text,
  p_document_id text
)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  p public.zx_projects;
  a public.zx_assets;
begin
  p := public.zx_check_key(p_project_id, p_edit_key);
  select * into a from public.zx_assets
    where id = p_document_id and project_id = p_project_id;
  if not found then
    raise exception using errcode = '22023', message = 'ZX_DOCUMENT_NOT_FOUND';
  end if;
  return jsonb_build_object(
    'id', a.id,
    'filename', a.filename,
    'mimeType', a.mime_type,
    'sizeBytes', a.size_bytes,
    'dataBase64', encode(a.data, 'base64')
  );
end;
$$;

create or replace function public.zx_assign_document_labels(
  p_project_id text,
  p_edit_key text,
  p_actor text,
  p_labels jsonb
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
  next_documents jsonb;
  changed_count integer := 0;
begin
  select * into p from public.zx_projects where id = p_project_id for update;
  if not found or p.edit_key_hash <> md5(coalesce(p_edit_key, '')) then
    raise exception using errcode = '28000', message = 'ZX_INVALID_KEY';
  end if;
  if p_labels is null or jsonb_typeof(p_labels) <> 'object' then
    raise exception using errcode = '22023', message = 'ZX_BAD_LABEL_MAP';
  end if;
  if (select count(*) from jsonb_object_keys(p_labels)) > 300 then
    raise exception using errcode = '22023', message = 'ZX_TOO_MANY_LABELS';
  end if;

  select count(*)::int into changed_count
  from public.zx_assets
  where project_id = p_project_id and p_labels ? id;
  if changed_count = 0 then
    return jsonb_build_object('id', p.id, 'title', p.title, 'version', p.version, 'state', p.state, 'updated_at', p.updated_at, 'unchanged', true);
  end if;

  update public.zx_assets a
    set label = left(btrim(coalesce(p_labels->>a.id, a.label)), 50),
        filename = case
          when p_labels->>a.id ~ '^[0-9]+$' then
            left(btrim(p_labels->>a.id), 50) ||
            case a.mime_type when 'image/png' then '.png' when 'image/webp' then '.webp' else '.jpg' end
          else a.filename
        end
    where a.project_id = p_project_id and p_labels ? a.id;

  select coalesce(jsonb_agg(
    case when p_labels ? (x->>'id')
      then jsonb_set(
        jsonb_set(x, '{label}', to_jsonb(left(btrim(p_labels->>(x->>'id')), 50)), true),
        '{filename}',
        to_jsonb(
          case
            when p_labels->>(x->>'id') ~ '^[0-9]+$' then
              left(btrim(p_labels->>(x->>'id')), 50) ||
              case x->>'mimeType' when 'image/png' then '.png' when 'image/webp' then '.webp' else '.jpg' end
            else x->>'filename'
          end
        ),
        true
      )
      else x end
    order by ord
  ), '[]'::jsonb)
  into next_documents
  from jsonb_array_elements(coalesce(p.state->'documents','[]'::jsonb)) with ordinality as t(x, ord);

  s := jsonb_set(p.state, '{documents}', next_documents, true);
  v := p.version + 1;
  update public.zx_projects set state = s, version = v, updated_at = now() where id = p.id;
  insert into public.zx_versions(project_id, version, state, actor, action, summary)
  values (p.id, v, s, actor, 'assign_labels', '统一编号 ' || changed_count || ' 份素材');
  return jsonb_build_object('id', p.id, 'title', p.title, 'version', v, 'state', s, 'updated_at', now(), 'unchanged', false);
end;
$$;

create or replace function public.zx_reclassify_documents(
  p_project_id text,
  p_edit_key text,
  p_actor text,
  p_categories jsonb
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
  next_documents jsonb;
  changed_count integer := 0;
begin
  select * into p from public.zx_projects where id = p_project_id for update;
  if not found or p.edit_key_hash <> md5(coalesce(p_edit_key, '')) then
    raise exception using errcode = '28000', message = 'ZX_INVALID_KEY';
  end if;
  if p_categories is null or jsonb_typeof(p_categories) <> 'object' then
    raise exception using errcode = '22023', message = 'ZX_BAD_CATEGORY_MAP';
  end if;
  if exists (
    select 1 from jsonb_each_text(p_categories) as e(k, val)
    where val not in ('person','base_model','top','outerwear','bottom','shoes','accessory','bad_example','authorization','generated')
  ) then
    raise exception using errcode = '22023', message = 'ZX_BAD_CATEGORY';
  end if;

  select count(*)::int into changed_count
  from public.zx_assets
  where project_id = p_project_id and p_categories ? id;
  if changed_count = 0 then
    return jsonb_build_object('id', p.id, 'title', p.title, 'version', p.version, 'state', p.state, 'updated_at', p.updated_at, 'unchanged', true);
  end if;

  update public.zx_assets a
    set category = p_categories->>a.id
    where a.project_id = p_project_id and p_categories ? a.id;

  select coalesce(jsonb_agg(
    case when p_categories ? (x->>'id') then
      jsonb_set(
        jsonb_set(x, '{category}', to_jsonb(p_categories->>(x->>'id')), true),
        '{categoryName}',
        to_jsonb(case p_categories->>(x->>'id')
          when 'person' then '人物参考' when 'top' then '内搭' when 'outerwear' then '上衣／外套'
          when 'bottom' then '裤子' when 'shoes' then '鞋' when 'accessory' then '配饰'
          when 'bad_example' then '反面教材'
          when 'generated' then 'AI生成候选图' when 'base_model' then '基础模特（穿衣前）'
          else '授权记录' end),
        true
      )
    else x end
    order by ord
  ), '[]'::jsonb)
  into next_documents
  from jsonb_array_elements(coalesce(p.state->'documents','[]'::jsonb)) with ordinality as t(x, ord);

  s := jsonb_set(p.state, '{documents}', next_documents, true);
  v := p.version + 1;
  update public.zx_projects set state = s, version = v, updated_at = now() where id = p.id;
  insert into public.zx_versions(project_id, version, state, actor, action, summary)
  values (p.id, v, s, actor, 'reclassify_documents', '按四步选款重新归类 ' || changed_count || ' 份服装素材');
  return jsonb_build_object('id', p.id, 'title', p.title, 'version', v, 'state', s, 'updated_at', now(), 'unchanged', false);
end;
$$;

create or replace function public.zx_batch_retire_documents(
  p_project_id text,
  p_edit_key text,
  p_actor text,
  p_document_ids jsonb,
  p_reason text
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
  reason text := left(coalesce(nullif(btrim(p_reason), ''), '自动筛选：图片不合格'), 300);
  next_documents jsonb;
  changed_count integer := 0;
begin
  select * into p from public.zx_projects where id = p_project_id for update;
  if not found or p.edit_key_hash <> md5(coalesce(p_edit_key, '')) then
    raise exception using errcode = '28000', message = 'ZX_INVALID_KEY';
  end if;
  if p_document_ids is null or jsonb_typeof(p_document_ids) <> 'array' then
    raise exception using errcode = '22023', message = 'ZX_BAD_DOCUMENT_LIST';
  end if;
  select count(*)::int into changed_count
  from public.zx_assets
  where project_id = p_project_id and id in (select jsonb_array_elements_text(p_document_ids))
    and retired_at is null;
  if changed_count = 0 then
    return jsonb_build_object('id', p.id, 'title', p.title, 'version', p.version, 'state', p.state, 'updated_at', p.updated_at, 'unchanged', true);
  end if;
  update public.zx_assets set retired_at = now()
    where project_id = p_project_id
      and id in (select jsonb_array_elements_text(p_document_ids))
      and retired_at is null;
  select coalesce(jsonb_agg(
    case when (x->>'id') in (select jsonb_array_elements_text(p_document_ids))
      and not coalesce((x->>'retired')::boolean,false)
      then x || jsonb_build_object('retired',true,'retiredBy',actor,'retiredAt',now(),'retiredReason',reason)
      else x end
    order by ord
  ), '[]'::jsonb)
  into next_documents
  from jsonb_array_elements(coalesce(p.state->'documents','[]'::jsonb)) with ordinality as t(x, ord);
  s := jsonb_set(p.state, '{documents}', next_documents, true);
  if s ? 'selection' then
    select coalesce(jsonb_object_agg(k, val), '{}'::jsonb) into next_documents
    from jsonb_each_text(s->'selection') as e(k, val)
    where val not in (select jsonb_array_elements_text(p_document_ids));
    s := jsonb_set(s, '{selection}', coalesce(next_documents, '{}'::jsonb), true);
  end if;
  v := p.version + 1;
  update public.zx_projects set state = s, version = v, updated_at = now() where id = p.id;
  insert into public.zx_versions(project_id, version, state, actor, action, summary)
  values (p.id, v, s, actor, 'batch_retire_documents', '自动停用 ' || changed_count || ' 份不合格素材：' || reason);
  return jsonb_build_object('id', p.id, 'title', p.title, 'version', v, 'state', s, 'updated_at', now(), 'unchanged', false);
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
revoke all on function public.zx_upload_document(text,text,text,text,text,text,text,text,text) from public;
revoke all on function public.zx_get_document(text,text,text) from public;
revoke all on function public.zx_assign_document_labels(text,text,text,jsonb) from public;
revoke all on function public.zx_reclassify_documents(text,text,text,jsonb) from public;
revoke all on function public.zx_batch_retire_documents(text,text,text,jsonb,text) from public;
revoke all on function public.zx_get_versions(text,text,integer) from public;

grant execute on function public.zx_create_project(text,text,text,text) to anon, authenticated;
grant execute on function public.zx_get_project(text,text) to anon, authenticated;
grant execute on function public.zx_apply(text,text,text,text,jsonb,text) to anon, authenticated;
grant execute on function public.zx_upload_document(text,text,text,text,text,text,text,text,text) to anon, authenticated;
grant execute on function public.zx_get_document(text,text,text) to anon, authenticated;
grant execute on function public.zx_assign_document_labels(text,text,text,jsonb) to anon, authenticated;
grant execute on function public.zx_reclassify_documents(text,text,text,jsonb) to anon, authenticated;
grant execute on function public.zx_batch_retire_documents(text,text,text,jsonb,text) to anon, authenticated;
grant execute on function public.zx_get_versions(text,text,integer) to anon, authenticated;
