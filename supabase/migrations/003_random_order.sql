-- ============================================================
-- 既存DB向けアップデート: 出題バッチ選出を完全ランダムに変更
-- Supabase Dashboard -> SQL Editor で1回実行してください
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
