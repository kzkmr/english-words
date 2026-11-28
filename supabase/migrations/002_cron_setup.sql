-- ============================================================
-- 毎正時（1時間おき）の自動通知スケジュール設定（pg_cron + pg_net）
--
-- 手順:
-- 1. Supabase Dashboard -> Database -> Extensions で
--    "pg_cron" と "pg_net" を有効化します。
-- 2. 下の <YOUR_PROJECT_REF> と <YOUR_CRON_SECRET> を書き換えて
--    SQL Editor で1回だけ実行します。
--    ※ <YOUR_CRON_SECRET> は Edge Function Secrets に設定した
--       CRON_SECRET と同じランダム文字列にしてください。
-- ============================================================

create extension if not exists pg_cron;
create extension if not exists pg_net;

-- 既存ジョブがあれば入れ替え
select cron.unschedule('english-words-hourly-dispatch')
where exists (
  select 1 from cron.job where jobname = 'english-words-hourly-dispatch'
);

-- 毎時 00 分に Edge Function を呼び出し
-- （時間帯 8:00〜22:00 JST・一時停止判定は Edge Function 側で user_settings を見て自動制御）
select cron.schedule(
  'english-words-hourly-dispatch',
  '0 * * * *',
  $$
  select net.http_post(
    url := 'https://<YOUR_PROJECT_REF>.supabase.co/functions/v1/dispatch-notifications',
    headers := jsonb_build_object(
      'Content-Type', 'application/json',
      'x-cron-secret', '<YOUR_CRON_SECRET>'
    ),
    body := '{"source":"pg_cron"}'::jsonb
  );
  $$
);
