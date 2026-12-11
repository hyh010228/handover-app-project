-- ============================================================================
-- 班次交接备忘录 (v5) · Supabase Postgres + RLS + Realtime + Private Storage
-- 业务规则：
--   1. 白班 A (08:00-20:00 当天)，夜班 B (20:00-次日08:00，过零点按前一天算)
--   2. 未完成待办不顺延，按 日期 + 固定班次 刷新
--   3. 首次使用选固定班次 (default_shift) 与默认一对一交接人 (default_partner_id)
--   4. 仅管理员可为成员开启额外可交接对象 (extra_partner_ids)
--   5. 普通员工仅看「交给我的」与「我交接的」；管理员看全组已发送交接（只读，不可代签）
--   6. 仅接收人本人可确认；已确认的交接单禁止硬删除；图片存私有桶，按权限签发临时链接
-- 本脚本可重复执行（幂等）。
-- ============================================================================

create extension if not exists pgcrypto;

-- ----------------------------------------------------------------------------
-- Tables
-- ----------------------------------------------------------------------------
create table if not exists public.teams (
  id uuid primary key default gen_random_uuid(),
  name text not null,
  invite_code text unique not null,
  invite_expires_at timestamptz,
  require_approval boolean not null default true,
  timezone text not null default 'Asia/Shanghai',
  created_at timestamptz not null default now()
);

create table if not exists public.team_integrations (
  team_id uuid primary key references public.teams(id) on delete cascade,
  wecom_webhook_url text,
  updated_at timestamptz not null default now()
);

create table if not exists public.team_members (
  id uuid primary key default gen_random_uuid(),
  team_id uuid not null references public.teams(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  username text not null,
  display_name text not null,
  duty text not null default '',
  wecom_mobile text,
  default_shift text check (default_shift in ('A', 'B')),
  default_partner_id uuid references auth.users(id),
  extra_partner_ids uuid[] not null default '{}',
  avatar_color text not null default 'bg-emerald-600',
  avatar_url text,
  role text not null default 'member' check (role in ('admin', 'member')),
  status text not null default 'pending_approval'
    check (status in ('pending_approval', 'active', 'disabled')),
  created_at timestamptz not null default now(),
  unique (team_id, user_id),
  unique (team_id, username)
);
alter table public.team_members add column if not exists avatar_url text;
-- 每个账号只属于一个小组
create unique index if not exists uq_team_members_user on public.team_members (user_id);

create table if not exists public.handovers (
  id uuid primary key default gen_random_uuid(),
  team_id uuid not null references public.teams(id) on delete cascade,
  from_id uuid not null references auth.users(id),
  to_id uuid not null references auth.users(id),
  handover_date date not null,
  shift_code text not null check (shift_code in ('A', 'B')),
  title text not null default '',
  sent boolean not null default false,
  status text not null default 'draft'
    check (status in ('draft', 'pending', 'updated_pending', 'confirmed')),
  confirmed_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (team_id, from_id, to_id, handover_date)
);

create table if not exists public.handover_items (
  id uuid primary key default gen_random_uuid(),
  handover_id uuid not null references public.handovers(id) on delete cascade,
  item_type text not null check (item_type in ('main', 'todo', 'memo', 'image')),
  content text not null default '',
  storage_path text,
  is_completed boolean not null default false,
  sort_order int not null default 0,
  updated_by uuid not null references auth.users(id),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists idx_handovers_team_date on public.handovers (team_id, handover_date desc);
create index if not exists idx_handovers_to_status on public.handovers (to_id, sent, status);
create index if not exists idx_handovers_from_date on public.handovers (from_id, handover_date desc);
create index if not exists idx_handover_items_order on public.handover_items (handover_id, sort_order);

-- ----------------------------------------------------------------------------
-- Helper Functions (SECURITY DEFINER 避免策略递归)
-- ----------------------------------------------------------------------------
create or replace function public.is_active_member(p_team_id uuid)
returns boolean language sql security definer set search_path = public stable as $$
  select exists (
    select 1 from public.team_members
    where team_id = p_team_id and user_id = auth.uid() and status = 'active'
  );
$$;

create or replace function public.is_team_admin(p_team_id uuid)
returns boolean language sql security definer set search_path = public stable as $$
  select exists (
    select 1 from public.team_members
    where team_id = p_team_id and user_id = auth.uid()
      and role = 'admin' and status = 'active'
  );
$$;

create or replace function public.can_view_handover(p_handover_id uuid)
returns boolean language sql security definer set search_path = public stable as $$
  select exists (
    select 1 from public.handovers h
    where h.id = p_handover_id
      and public.is_active_member(h.team_id)
      and (
        h.from_id = auth.uid()
        or (h.sent = true and (h.to_id = auth.uid() or public.is_team_admin(h.team_id)))
      )
  );
$$;

-- 当前用户是否为该交接单的发起人
create or replace function public.is_handover_sender(p_handover_id uuid)
returns boolean language sql security definer set search_path = public stable as $$
  select exists (
    select 1 from public.handovers h
    where h.id = p_handover_id and h.from_id = auth.uid()
      and public.is_active_member(h.team_id)
  );
$$;

-- 当前用户是否可向 p_to 发起交接（默认交接人或管理员开启的额外对象，且对方在岗）
create or replace function public.can_send_to(p_team_id uuid, p_to uuid)
returns boolean language sql security definer set search_path = public stable as $$
  select exists (
    select 1 from public.team_members me
    join public.team_members target
      on target.team_id = me.team_id and target.user_id = p_to and target.status = 'active'
    where me.team_id = p_team_id and me.user_id = auth.uid() and me.status = 'active'
      and p_to <> auth.uid()
      and (me.default_partner_id = p_to or p_to = any (me.extra_partner_ids))
  );
$$;

-- 安全解析 uuid（存储路径不合法时返回 null 而不是报错）
create or replace function public.try_uuid(p text)
returns uuid language plpgsql immutable as $$
begin
  return p::uuid;
exception when others then
  return null;
end;
$$;

-- ----------------------------------------------------------------------------
-- Triggers
-- ----------------------------------------------------------------------------
create or replace function public.touch_updated_at()
returns trigger language plpgsql as $$
begin
  new.updated_at := now();
  return new;
end;
$$;

drop trigger if exists trg_handovers_touch on public.handovers;
create trigger trg_handovers_touch before update on public.handovers
  for each row execute function public.touch_updated_at();

drop trigger if exists trg_items_touch on public.handover_items;
create trigger trg_items_touch before update on public.handover_items
  for each row execute function public.touch_updated_at();

drop trigger if exists trg_integrations_touch on public.team_integrations;
create trigger trg_integrations_touch before update on public.team_integrations
  for each row execute function public.touch_updated_at();

-- 成员资料字段守卫：本人只能改资料/班次/默认交接人；角色、状态、额外交接对象仅管理员可改
create or replace function public.guard_member_update()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  if auth.uid() is null then return new; end if; -- service role
  if new.team_id <> old.team_id or new.user_id <> old.user_id or new.username <> old.username then
    raise exception 'team_id / user_id / username 不可修改';
  end if;
  if not public.is_team_admin(old.team_id) then
    if new.role <> old.role or new.status <> old.status then
      raise exception '仅管理员可修改角色或状态';
    end if;
  elsif old.user_id = auth.uid() and (new.role <> 'admin' or new.status <> 'active')
        and current_setting('app.transferring_admin', true) is distinct from '1' then
    raise exception '管理员不能降级或停用自己';
  end if;
  return new;
end;
$$;

-- 管理员权限原子转移：将指定在岗成员升为管理员，同时将自己降为普通成员
create or replace function public.transfer_team_admin(p_team_id uuid, p_target_user_id uuid)
returns void language plpgsql security definer set search_path = public as $$
begin
  if auth.uid() is null then
    raise exception '未登录';
  end if;
  if p_target_user_id = auth.uid() then
    raise exception '不能转让给自己';
  end if;
  if not public.is_team_admin(p_team_id) then
    raise exception '仅管理员可执行权限转移';
  end if;
  if not exists (
    select 1 from public.team_members
    where team_id = p_team_id and user_id = p_target_user_id and status = 'active'
  ) then
    raise exception '目标成员不存在或未在岗';
  end if;

  perform set_config('app.transferring_admin', '1', true);
  update public.team_members set role = 'admin'
    where team_id = p_team_id and user_id = p_target_user_id;
  update public.team_members set role = 'member'
    where team_id = p_team_id and user_id = auth.uid();
end;
$$;
grant execute on function public.transfer_team_admin(uuid, uuid) to authenticated;

drop trigger if exists trg_guard_member_update on public.team_members;
create trigger trg_guard_member_update before update on public.team_members
  for each row execute function public.guard_member_update();

-- 交接单插入：班次取发起人固定班次，状态必须从草稿开始
create or replace function public.prepare_handover_insert()
returns trigger language plpgsql security definer set search_path = public as $$
declare v_shift text;
begin
  if auth.uid() is null then return new; end if;
  select default_shift into v_shift from public.team_members
    where team_id = new.team_id and user_id = new.from_id;
  new.shift_code := coalesce(v_shift, new.shift_code);
  new.sent := false;
  new.status := 'draft';
  new.confirmed_at := null;
  return new;
end;
$$;

drop trigger if exists trg_prepare_handover_insert on public.handovers;
create trigger trg_prepare_handover_insert before insert on public.handovers
  for each row execute function public.prepare_handover_insert();

-- 交接单更新守卫：发起人不可自确认；接收人只能把待确认改为已确认；管理员不可代签
create or replace function public.guard_handover_update()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  if auth.uid() is null then return new; end if; -- service role
  if new.team_id <> old.team_id or new.from_id <> old.from_id or new.to_id <> old.to_id
     or new.handover_date <> old.handover_date or new.shift_code <> old.shift_code then
    raise exception '交接对象、日期与班次不可修改';
  end if;

  if auth.uid() = old.from_id then
    if new.status = 'confirmed' and old.status <> 'confirmed' then
      raise exception '发起人不能确认自己的交接';
    end if;
    if old.sent and not new.sent then
      raise exception '已发送的交接不能撤回';
    end if;
    if new.status = 'draft' and old.sent then
      raise exception '已发送的交接不能回到草稿';
    end if;
    if old.status = 'confirmed' and new.status = 'confirmed' and new.title <> old.title then
      new.status := 'updated_pending';
    end if;
    if new.status in ('pending', 'updated_pending') then
      new.sent := true;
    end if;
    if new.status <> 'confirmed' then
      new.confirmed_at := null;
    else
      new.confirmed_at := old.confirmed_at;
    end if;
    return new;
  end if;

  if auth.uid() = old.to_id then
    if not (old.sent and old.status in ('pending', 'updated_pending') and new.status = 'confirmed')
       or new.title <> old.title or new.sent <> old.sent then
      raise exception '接收人只能确认待确认的交接';
    end if;
    new.confirmed_at := now();
    return new;
  end if;

  raise exception '无权修改该交接';
end;
$$;

drop trigger if exists trg_guard_handover_update on public.handovers;
create trigger trg_guard_handover_update before update on public.handovers
  for each row execute function public.guard_handover_update();

-- 已确认的交接单禁止硬删除（对 service role 同样生效）
create or replace function public.prevent_confirmed_delete()
returns trigger language plpgsql as $$
begin
  if old.status = 'confirmed' or old.confirmed_at is not null then
    raise exception '已确认的交接单禁止删除';
  end if;
  return old;
end;
$$;

drop trigger if exists trg_prevent_confirmed_delete on public.handovers;
create trigger trg_prevent_confirmed_delete before delete on public.handovers
  for each row execute function public.prevent_confirmed_delete();

-- 内容块守卫：接收人只能勾选待办；发起人修改已确认内容 → 自动变为「更新待再确认」
create or replace function public.guard_item_write()
returns trigger language plpgsql security definer set search_path = public as $$
declare h public.handovers%rowtype;
begin
  if auth.uid() is null then
    return case when tg_op = 'DELETE' then old else new end;
  end if;
  select * into h from public.handovers
    where id = case when tg_op = 'DELETE' then old.handover_id else new.handover_id end;

  -- 父交接单已被删除（草稿级联删除）时放行
  if not found then
    if tg_op = 'DELETE' then return old; end if;
    raise exception '交接单不存在';
  end if;

  if tg_op = 'UPDATE' and new.handover_id <> old.handover_id then
    raise exception '内容块不可移动到其他交接单';
  end if;

  if auth.uid() = h.to_id and auth.uid() <> h.from_id then
    if tg_op <> 'UPDATE' or new.item_type <> 'todo'
       or new.content <> old.content or new.item_type <> old.item_type
       or new.storage_path is distinct from old.storage_path or new.sort_order <> old.sort_order then
      raise exception '接收人只能勾选待办';
    end if;
    new.updated_by := auth.uid();
    return new;
  end if;

  if auth.uid() = h.from_id then
    if h.status = 'confirmed' then
      update public.handovers set status = 'updated_pending' where id = h.id;
    end if;
    if tg_op = 'DELETE' then return old; end if;
    new.updated_by := auth.uid();
    return new;
  end if;

  raise exception '无权修改交接内容';
end;
$$;

drop trigger if exists trg_guard_item_write on public.handover_items;
create trigger trg_guard_item_write before insert or update or delete on public.handover_items
  for each row execute function public.guard_item_write();

-- ----------------------------------------------------------------------------
-- RLS
-- ----------------------------------------------------------------------------
alter table public.teams enable row level security;
alter table public.team_integrations enable row level security;
alter table public.team_members enable row level security;
alter table public.handovers enable row level security;
alter table public.handover_items enable row level security;

-- teams
drop policy if exists "teams_select" on public.teams;
create policy "teams_select" on public.teams
  for select using (public.is_active_member(id));
drop policy if exists "teams_update_admin" on public.teams;
create policy "teams_update_admin" on public.teams
  for update using (public.is_team_admin(id)) with check (public.is_team_admin(id));

-- team_integrations (仅管理员可读写企微 Webhook)
drop policy if exists "integrations_admin_all" on public.team_integrations;
create policy "integrations_admin_all" on public.team_integrations
  for all using (public.is_team_admin(team_id))
  with check (public.is_team_admin(team_id));

-- team_members (字段级限制见 guard_member_update 触发器)
drop policy if exists "members_select" on public.team_members;
create policy "members_select" on public.team_members
  for select using (public.is_active_member(team_id) or user_id = auth.uid());
drop policy if exists "members_update_self" on public.team_members;
drop policy if exists "members_update_admin" on public.team_members;
drop policy if exists "members_update" on public.team_members;
create policy "members_update" on public.team_members
  for update using (
    (user_id = auth.uid() and status = 'active') or public.is_team_admin(team_id)
  )
  with check (
    (user_id = auth.uid() and status = 'active') or public.is_team_admin(team_id)
  );

-- handovers（直接用当前行字段判断，避免 INSERT ... RETURNING 时 STABLE 函数查不到刚插入的新行）
drop policy if exists "handovers_select" on public.handovers;
create policy "handovers_select" on public.handovers
  for select using (
    public.is_active_member(team_id)
    and (
      from_id = auth.uid()
      or (sent = true and (to_id = auth.uid() or public.is_team_admin(team_id)))
    )
  );

drop policy if exists "handovers_insert" on public.handovers;
create policy "handovers_insert" on public.handovers
  for insert with check (
    from_id = auth.uid() and public.can_send_to(team_id, to_id)
  );

-- 发起人与接收人可更新（具体允许的字段与状态流转见 guard_handover_update 触发器）
drop policy if exists "handovers_update_sender" on public.handovers;
drop policy if exists "handovers_confirm_receiver_only" on public.handovers;
drop policy if exists "handovers_update_participants" on public.handovers;
create policy "handovers_update_participants" on public.handovers
  for update using (
    public.is_active_member(team_id)
    and (from_id = auth.uid() or (sent = true and to_id = auth.uid()))
  )
  with check (from_id = auth.uid() or to_id = auth.uid());

-- 仅未发送的草稿可由发起人删除；已确认的交接单由触发器兜底禁止删除
drop policy if exists "handovers_delete_unconfirmed_only" on public.handovers;
drop policy if exists "handovers_delete_draft_only" on public.handovers;
create policy "handovers_delete_draft_only" on public.handovers
  for delete using (
    from_id = auth.uid() and sent = false and status = 'draft'
    and public.is_active_member(team_id)
  );

-- handover_items (字段级限制见 guard_item_write 触发器)
drop policy if exists "items_select" on public.handover_items;
create policy "items_select" on public.handover_items
  for select using (public.can_view_handover(handover_id));

drop policy if exists "items_write_participants" on public.handover_items;
drop policy if exists "items_insert_sender" on public.handover_items;
create policy "items_insert_sender" on public.handover_items
  for insert with check (public.is_handover_sender(handover_id));

drop policy if exists "items_update_participants" on public.handover_items;
create policy "items_update_participants" on public.handover_items
  for update using (
    exists (
      select 1 from public.handovers h
      where h.id = handover_id
        and public.is_active_member(h.team_id)
        and (h.from_id = auth.uid() or (h.sent = true and h.to_id = auth.uid()))
    )
  );

drop policy if exists "items_delete_sender" on public.handover_items;
create policy "items_delete_sender" on public.handover_items
  for delete using (public.is_handover_sender(handover_id));

-- ----------------------------------------------------------------------------
-- Realtime（幂等添加）
-- ----------------------------------------------------------------------------
do $$
declare t text;
begin
  foreach t in array array['handovers', 'handover_items', 'team_members'] loop
    if not exists (
      select 1 from pg_publication_tables
      where pubname = 'supabase_realtime' and schemaname = 'public' and tablename = t
    ) then
      execute format('alter publication supabase_realtime add table public.%I', t);
    end if;
  end loop;
end;
$$;

-- ----------------------------------------------------------------------------
-- Private Storage Bucket（路径格式：{team_id}/{handover_id}/{uuid}.{ext}）
-- ----------------------------------------------------------------------------
insert into storage.buckets (id, name, public)
values ('handover-attachments', 'handover-attachments', false)
on conflict (id) do nothing;

drop policy if exists "attachments_read" on storage.objects;
create policy "attachments_read" on storage.objects
  for select using (
    bucket_id = 'handover-attachments'
    and public.can_view_handover(public.try_uuid((storage.foldername(name))[2]))
  );

drop policy if exists "attachments_insert" on storage.objects;
create policy "attachments_insert" on storage.objects
  for insert with check (
    bucket_id = 'handover-attachments'
    and public.is_handover_sender(public.try_uuid((storage.foldername(name))[2]))
  );

drop policy if exists "attachments_delete" on storage.objects;
create policy "attachments_delete" on storage.objects
  for delete using (
    bucket_id = 'handover-attachments'
    and public.is_handover_sender(public.try_uuid((storage.foldername(name))[2]))
  );

-- Public Storage Bucket for Member Avatars（路径格式：{user_id}/avatar.jpg）
insert into storage.buckets (id, name, public)
values ('avatars', 'avatars', true)
on conflict (id) do nothing;

drop policy if exists "avatars_read" on storage.objects;
create policy "avatars_read" on storage.objects
  for select using (bucket_id = 'avatars');

drop policy if exists "avatars_write_self" on storage.objects;
create policy "avatars_write_self" on storage.objects
  for insert with check (
    bucket_id = 'avatars' and (storage.foldername(name))[1] = auth.uid()::text
  );

drop policy if exists "avatars_update_self" on storage.objects;
create policy "avatars_update_self" on storage.objects
  for update using (
    bucket_id = 'avatars' and (storage.foldername(name))[1] = auth.uid()::text
  );

drop policy if exists "avatars_delete_self" on storage.objects;
create policy "avatars_delete_self" on storage.objects
  for delete using (
    bucket_id = 'avatars' and (storage.foldername(name))[1] = auth.uid()::text
  );
