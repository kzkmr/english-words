import * as webpush from '@negrel/webpush';
import { createClient } from '@supabase/supabase-js';

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type, x-cron-secret',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};

interface UserSettingRow {
  user_id: string;
  interval_minutes: number;
  words_per_batch: number;
  notify_start_hour: number;
  notify_end_hour: number;
  is_paused: boolean;
  timezone: string;
}

interface WordRow {
  id: string;
  word: string;
  meaning: string;
}

interface PushSubscriptionRow {
  id: string;
  endpoint: string;
  p256dh: string;
  auth: string;
}

let cachedAppServer: webpush.ApplicationServer | null = null;

async function getPushAppServer(): Promise<webpush.ApplicationServer | null> {
  if (cachedAppServer) return cachedAppServer;

  const rawKeys = Deno.env.get('VAPID_KEYS_JSON');
  if (!rawKeys) return null;

  const subject = Deno.env.get('VAPID_SUBJECT') || 'mailto:english-words@example.com';
  const exportedKeys = JSON.parse(rawKeys);
  const vapidKeys = await webpush.importVapidKeys(exportedKeys);

  cachedAppServer = await webpush.ApplicationServer.new({
    contactInformation: subject,
    vapidKeys,
  });
  return cachedAppServer;
}

function getCurrentHourInTimezone(timezone: string): number {
  try {
    const formatter = new Intl.DateTimeFormat('en-US', {
      timeZone: timezone || 'Asia/Tokyo',
      hour: 'numeric',
      hourCycle: 'h23',
    });
    return Number(formatter.format(new Date()));
  } catch {
    const formatter = new Intl.DateTimeFormat('en-US', {
      timeZone: 'Asia/Tokyo',
      hour: 'numeric',
      hourCycle: 'h23',
    });
    return Number(formatter.format(new Date()));
  }
}

function isHourWithinWindow(hour: number, startHour: number, endHour: number): boolean {
  if (startHour <= endHour) {
    return hour >= startHour && hour <= endHour;
  }
  return hour >= startHour || hour <= endHour;
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...CORS_HEADERS, 'Content-Type': 'application/json' },
  });
}

async function dispatchForUser(
  supabaseAdmin: ReturnType<typeof createClient>,
  appServer: webpush.ApplicationServer | null,
  setting: UserSettingRow,
  manual: boolean,
) {
  if (!manual) {
    if (setting.is_paused) {
      return { userId: setting.user_id, skipped: 'paused' };
    }
    const hour = getCurrentHourInTimezone(setting.timezone);
    if (!isHourWithinWindow(hour, setting.notify_start_hour, setting.notify_end_hour)) {
      return { userId: setting.user_id, skipped: `outside_window_hour_${hour}` };
    }
  }

  // 1. 未習得単語から最大N語を選出し notification_batches へ保存
  //    → INSERT をトリガーに Mac 側へ Supabase Realtime が即時発火する
  const { data: rpcRows, error: rpcError } = await supabaseAdmin.rpc('create_next_word_batch', {
    p_user_id: setting.user_id,
    p_limit: setting.words_per_batch || 5,
  });
  if (rpcError) {
    throw new Error(`create_next_word_batch failed: ${rpcError.message}`);
  }

  const created = Array.isArray(rpcRows) ? rpcRows[0] : rpcRows;
  if (!created?.batch_id) {
    return { userId: setting.user_id, skipped: 'no_unmastered_words', batch: null, pushSent: 0 };
  }

  const wordIds: string[] = created.word_ids || [];
  const { data: wordsData } = await supabaseAdmin
    .from('words')
    .select('id, word, meaning')
    .in('id', wordIds);

  const byId = new Map<string, WordRow>((wordsData || []).map((w: WordRow) => [w.id, w]));
  const orderedWords = wordIds.map((id) => byId.get(id)).filter(Boolean) as WordRow[];

  // 1単語につき 単語1行 + 日本語訳1行
  const pushBody = orderedWords.map((w) => `${w.word}\n${w.meaning}`).join('\n');
  const payload = JSON.stringify({
    title: `English Words（${orderedWords.length}語）`,
    body: pushBody,
    batchId: created.batch_id,
    count: orderedWords.length,
  });

  // 2. 登録済みの iPhone / モバイル端末へ Web Push を同時送信
  let pushSent = 0;
  let pushFailed = 0;
  let pushSkippedReason: string | null = null;

  if (!appServer) {
    pushSkippedReason = 'VAPID_KEYS_JSON not configured';
  } else {
    const { data: subs } = await supabaseAdmin
      .from('push_subscriptions')
      .select('id, endpoint, p256dh, auth')
      .eq('user_id', setting.user_id);

    for (const sub of (subs || []) as PushSubscriptionRow[]) {
      try {
        const subscriber = appServer.subscribe({
          endpoint: sub.endpoint,
          keys: {
            p256dh: sub.p256dh,
            auth: sub.auth,
          },
        });
        await subscriber.pushTextMessage(payload, {
          ttl: 3600,
          urgency: webpush.Urgency.High,
        });
        pushSent += 1;
      } catch (err) {
        pushFailed += 1;
        if (err instanceof webpush.PushMessageError && err.isGone()) {
          // 失効した購読情報を自動削除
          await supabaseAdmin.from('push_subscriptions').delete().eq('id', sub.id);
        } else {
          console.error('Web Push delivery error:', err);
        }
      }
    }
  }

  return {
    userId: setting.user_id,
    batch: {
      id: created.batch_id,
      created_at: created.batch_created_at,
      word_ids: wordIds,
    },
    pushSent,
    pushFailed,
    pushSkippedReason,
  };
}

Deno.serve(async (req: Request) => {
  if (req.method === 'OPTIONS') {
    return new Response('ok', { headers: CORS_HEADERS });
  }
  if (req.method !== 'POST') {
    return jsonResponse({ error: 'Method not allowed' }, 405);
  }

  try {
    const supabaseUrl = Deno.env.get('SUPABASE_URL');
    const serviceRoleKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY');
    if (!supabaseUrl || !serviceRoleKey) {
      return jsonResponse({ error: 'Missing Supabase server env vars' }, 500);
    }

    const supabaseAdmin = createClient(supabaseUrl, serviceRoleKey, {
      auth: { autoRefreshToken: false, persistSession: false },
    });

    const body = await req.json().catch(() => ({}));
    const cronSecret = Deno.env.get('CRON_SECRET');
    const providedCronSecret = req.headers.get('x-cron-secret');
    const isCronCall = Boolean(cronSecret && providedCronSecret && providedCronSecret === cronSecret);

    const appServer = await getPushAppServer();

    // Case 1: 毎時 Cron（pg_cron）からの呼び出し
    if (isCronCall) {
      const { data: settingsRows, error } = await supabaseAdmin.from('user_settings').select('*');
      if (error) throw error;

      const results = [];
      for (const setting of (settingsRows || []) as UserSettingRow[]) {
        results.push(await dispatchForUser(supabaseAdmin, appServer, setting, false));
      }
      return jsonResponse({ ok: true, mode: 'cron', results });
    }

    // Case 2: Mac / iPhone アプリからの手動「今すぐ通知」
    const authHeader = req.headers.get('Authorization') || '';
    const jwt = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
    if (!jwt) {
      return jsonResponse({ error: 'Unauthorized' }, 401);
    }

    const { data: userData, error: authError } = await supabaseAdmin.auth.getUser(jwt);
    if (authError || !userData?.user) {
      return jsonResponse({ error: 'Invalid token' }, 401);
    }

    const userId = userData.user.id;
    const { data: settingRow } = await supabaseAdmin
      .from('user_settings')
      .select('*')
      .eq('user_id', userId)
      .maybeSingle();

    const effectiveSetting: UserSettingRow = settingRow || {
      user_id: userId,
      interval_minutes: 60,
      words_per_batch: 5,
      notify_start_hour: 8,
      notify_end_hour: 22,
      is_paused: false,
      timezone: 'Asia/Tokyo',
    };

    const result = await dispatchForUser(
      supabaseAdmin,
      appServer,
      effectiveSetting,
      Boolean(body?.manual ?? true),
    );
    return jsonResponse({ ok: true, mode: 'manual', ...result });
  } catch (err) {
    console.error('dispatch-notifications error:', err);
    return jsonResponse(
      { error: err instanceof Error ? err.message : 'Internal server error' },
      500,
    );
  }
});
