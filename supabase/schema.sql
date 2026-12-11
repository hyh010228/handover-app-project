-- ============================================================================
-- 班次交接备忘录 (v4 正式版) · Supabase Postgres + RLS + Realtime + Private Storage
-- 业务规则：
--   1. 白班 A (08:00-20:00 当天)，夜班 B (20:00-次日08:00，过零点按前一天算)
--   2. 未完成待办不顺延，按 日期 + 固定班次 刷新
--   3. 首次使用选固定班次 (default_shift) 与默认一对一交接人 (default_partner_id)
--   4. 后台可为成员开启额外可交接对象 (extra_partner_ids)
--   5. 双角色隔离：普通员工仅看「交给我的」与「我交接的」；管理员看全组已发送交接（不可代签）
--   6. 已确认的交接单禁止硬删除；图片存私有桶，按权限签发临时链接
-- ============================================================================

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
  role text not null default 'member' check (role in ('admin', 'member')),
  status text not null default 'pending_approval'
    check (status in ('pending_approval', 'active', 'disabled')),
  created_at timestamptz not null default now(),
  unique (team_id, user_id),
  unique (team_id, username)
);

-- 定向交接主表：from_id -> to_id（每天每位接收人一份当班交接备忘）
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

-- 混合备忘内容块：主要(main) / 待办(todo) / 备忘文本(memo) / 图片(image)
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
-- RLS Helper Functions (SECURITY DEFINER 避免策略递归)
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

-- ----------------------------------------------------------------------------
-- Enable RLS
-- ----------------------------------------------------------------------------
alter table public.teams enable row level security;
alter table public.team_integrations enable row level security;
alter table public.team_members enable row level security;
alter table public.handovers enable row level security;
alter table public.handover_items enable row level security;

-- teams
create policy "teams_select" on public.teams
  for select using (public.is_active_member(id));
create policy "teams_update_admin" on public.teams
  for update using (public.is_team_admin(id));

-- team_integrations (仅管理员可读写企微 Webhook)
create policy "integrations_admin_all" on public.team_integrations
  for all using (public.is_team_admin(team_id))
  with check (public.is_team_admin(team_id));

-- team_members (本人可改职责/固定班次/默认交接人，不可自提管理员)
create policy "members_select" on public.team_members
  for select using (public.is_active_member(team_id) or user_id = auth.uid());

create policy "members_update_self" on public.team_members
  for update using (user_id = auth.uid() and status = 'active')
  with check (
    user_id = auth.uid()
    and status = 'active'
    and role = (select role from public.team_members where id = team_members.id)
  );

create policy "members_update_admin" on public.team_members
  for update using (public.is_team_admin(team_id));

-- handovers
create policy "handovers_select" on public.handovers
  for select using (public.can_view_handover(id));

create policy "handovers_insert" on public.handovers
  for insert with check (
    public.is_active_member(team_id)
    and from_id = auth.uid()
  );

-- 发起人可编辑/发送自己的交接单；接收人本人可点击确认（管理员不可代签他人交接）
create policy "handovers_update_sender" on public.handovers
  for update using (public.is_active_member(team_id) and from_id = auth.uid())
  with check (from_id = auth.uid());

create policy "handovers_confirm_receiver_only" on public.handovers
  for update using (
    public.is_active_member(team_id)
    and sent = true
    and to_id = auth.uid()
  )
  with check (
    to_id = auth.uid()
    and status = 'confirmed'
  );

-- 已确认的交接单禁止硬删除
create policy "handovers_delete_unconfirmed_only" on public.handovers
  for delete using (
    from_id = auth.uid()
    and status <> 'confirmed'
  );

-- handover_items (参与双方可读写/勾选待办；管理员对他人交接只读)
create policy "items_select" on public.handover_items
  for select using (public.can_view_handover(handover_id));

create policy "items_write_participants" on public.handover_items
  for all using (
    exists (
      select 1 from public.handovers h
      where h.id = handover_id
        and public.is_active_member(h.team_id)
        and (h.from_id = auth.uid() or (h.sent = true and h.to_id = auth.uid()))
    )
  );

-- Enable Realtime
alter publication supabase_realtime add table
  public.handovers,
  public.handover_items,
  public.team_members;

-- Private Storage Bucket for Handover Photos
insert into storage.buckets (id, name, public)
values ('handover-attachments', 'handover-attachments', false)
on conflict (id) do nothing;

create policy "attachments_read" on storage.objects
  for select using (
    bucket_id = 'handover-attachments'
    and public.can_view_handover((storage.foldername(name))[2]::uuid)
  );

create policy "attachments_insert" on storage.objects
  for insert with check (
    bucket_id = 'handover-attachments'
    and public.can_view_handover((storage.foldername(name))[2]::uuid)
  );
