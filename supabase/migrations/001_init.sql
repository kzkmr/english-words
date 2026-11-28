-- ============================================================
-- english-words: Initial Schema, RLS, Realtime & Batch RPC
-- Run this SQL once in Supabase Dashboard -> SQL Editor
-- ============================================================

create extension if not exists pgcrypto;

-- 1. words: 英単語と主要な日本語訳・習得状態
create table if not exists public.words (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade default auth.uid(),
  word text not null check (char_length(trim(word)) > 0),
  meaning text not null check (char_length(trim(meaning)) > 0),
  is_mastered boolean not null default false,
  notify_count integer not null default 0 check (notify_count >= 0),
  last_notified_at timestamptz,
  mastered_at timestamptz,
  created_at timestamptz not null default now()
);

create index if not exists idx_words_user_active
  on public.words (user_id, is_mastered, notify_count asc, last_notified_at asc nulls first);

create index if not exists idx_words_user_created
  on public.words (user_id, created_at desc);

-- 2. notification_batches: 1時間ごとの出題バッチ（Mac & iPhone で同じ5組を共有）
create table if not exists public.notification_batches (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade default auth.uid(),
  word_ids uuid[] not null,
  created_at timestamptz not null default now()
);

create index if not exists idx_batches_user_created
  on public.notification_batches (user_id, created_at desc);

-- 3. push_subscriptions: iPhone (iOS Safari PWA) などの Web Push 送信先
create table if not exists public.push_subscriptions (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade default auth.uid(),
  endpoint text not null,
  p256dh text not null,
  auth text not null,
  device_name text not null default 'iPhone',
  created_at timestamptz not null default now(),
  unique (user_id, endpoint)
);

-- 4. user_settings: 通知間隔・通知時間帯（デフォルト 8:00〜22:00 JST）・一時停止
create table if not exists public.user_settings (
  user_id uuid primary key references auth.users(id) on delete cascade default auth.uid(),
  interval_minutes integer not null default 60 check (interval_minutes between 5 and 1440),
  words_per_batch integer not null default 5 check (words_per_batch between 1 and 20),
  notify_start_hour integer not null default 8 check (notify_start_hour between 0 and 23),
  notify_end_hour integer not null default 22 check (notify_end_hour between 0 and 23),
  is_paused boolean not null default false,
  timezone text not null default 'Asia/Tokyo',
  updated_at timestamptz not null default now()
);

-- 新規ユーザー作成時に自動で user_settings レコードを作成
create or replace function public.handle_new_user_settings()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  insert into public.user_settings (user_id)
  values (new.id)
  on conflict (user_id) do nothing;
  return new;
end;
$$;

drop trigger if exists on_auth_user_created_settings on auth.users;
create trigger on_auth_user_created_settings
  after insert on auth.users
  for each row execute function public.handle_new_user_settings();

-- 既存ユーザーがいる場合にも user_settings を補完
insert into public.user_settings (user_id)
select id from auth.users
on conflict (user_id) do nothing;

-- ============================================================
-- Row Level Security (本人以外のアクセスを完全に遮断)
-- ============================================================

alter table public.words enable row level security;
alter table public.notification_batches enable row level security;
alter table public.push_subscriptions enable row level security;
alter table public.user_settings enable row level security;

drop policy if exists "words_own_all" on public.words;
create policy "words_own_all" on public.words
  for all
  using (auth.uid() = user_id)
  with check (auth.uid() = user_id);

drop policy if exists "batches_own_all" on public.notification_batches;
create policy "batches_own_all" on public.notification_batches
  for all
  using (auth.uid() = user_id)
  with check (auth.uid() = user_id);

drop policy if exists "push_subs_own_all" on public.push_subscriptions;
create policy "push_subs_own_all" on public.push_subscriptions
  for all
  using (auth.uid() = user_id)
  with check (auth.uid() = user_id);

drop policy if exists "settings_own_all" on public.user_settings;
create policy "settings_own_all" on public.user_settings
  for all
  using (auth.uid() = user_id)
  with check (auth.uid() = user_id);

-- ============================================================
-- Realtime 有効化（Mac & iPhone 間の即時通知・チェック同期）
-- ============================================================

do $$
begin
  if not exists (
    select 1 from pg_publication_tables
    where pubname = 'supabase_realtime' and schemaname = 'public' and tablename = 'words'
  ) then
    alter publication supabase_realtime add table public.words;
  end if;

  if not exists (
    select 1 from pg_publication_tables
    where pubname = 'supabase_realtime' and schemaname = 'public' and tablename = 'notification_batches'
  ) then
    alter publication supabase_realtime add table public.notification_batches;
  end if;

  if not exists (
    select 1 from pg_publication_tables
    where pubname = 'supabase_realtime' and schemaname = 'public' and tablename = 'user_settings'
  ) then
    alter publication supabase_realtime add table public.user_settings;
  end if;
end;
$$;

-- ============================================================
-- 出題バッチ生成 RPC（未チェック単語からランダムに最大N語を選出）
-- ============================================================

create or replace function public.create_next_word_batch(
  p_user_id uuid,
  p_limit integer default 5
)
returns table (
  batch_id uuid,
  batch_created_at timestamptz,
  word_ids uuid[]
)
language plpgsql
security definer
set search_path = public
as $$
declare
  v_selected_ids uuid[];
  v_batch_id uuid;
  v_created_at timestamptz;
begin
  -- ログイン中ユーザー自身、または service_role（Edge Function）のみ許可
  if auth.uid() is not null and auth.uid() <> p_user_id then
    raise exception 'Permission denied';
  end if;

  select array_agg(picked.id)
  into v_selected_ids
  from (
    select w.id
    from public.words w
    where w.user_id = p_user_id
      and w.is_mastered = false
    order by random()
    limit greatest(1, least(coalesce(p_limit, 5), 20))
  ) as picked;

  -- 未習得単語が0件ならバッチを作らない
  if v_selected_ids is null or array_length(v_selected_ids, 1) is null then
    return;
  end if;

  update public.words
  set
    notify_count = notify_count + 1,
    last_notified_at = now()
  where id = any(v_selected_ids);

  insert into public.notification_batches (user_id, word_ids)
  values (p_user_id, v_selected_ids)
  returning id, created_at into v_batch_id, v_created_at;

  return query select v_batch_id, v_created_at, v_selected_ids;
end;
$$;

grant execute on function public.create_next_word_batch(uuid, integer) to authenticated, service_role;
