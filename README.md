# English Words — Mac + iPhone 同時プッシュ英単語学習アプリ

1時間おき（デフォルト 8:00〜22:00 JST）に、未習得の英単語を **1単語につき「単語1行・日本語訳1行」で5組ずつ**、Mac（画面右上のリマインダー風独自ポップアップ）と iPhone（PWA Web Push）に同時通知する個人向け学習アプリです。

Mac・iPhone どちらでチェックした単語も即座に同期され、以降は二度と表示されなくなります（誤操作時は「チェック済み」一覧から復元可能）。

---

## ディレクトリ構成

```text
english-words/
├── apps/
│   ├── desktop/        # Mac メニューバー常駐アプリ (Electron + Vite)
│   └── mobile-web/     # iPhone 用 PWA (Vite + Service Worker + Web Push)
├── supabase/
│   ├── migrations/
│   │   ├── 001_init.sql       # DBテーブル・RLS・Realtime・バッチ選出RPC
│   │   └── 002_cron_setup.sql # 毎正時の自動通知スケジュール (pg_cron)
│   └── functions/
│       └── dispatch-notifications/ # 5単語選出 + iPhone Web Push 送信
├── scripts/
│   ├── generate-vapid.mjs     # Web Push 用 VAPID 鍵生成（依存なし）
│   └── generate-icons.mjs     # PWA 用 PNG アイコン生成
└── .github/workflows/
    └── deploy-pages.yml       # GitHub Pages 自動デプロイ
```

---

## 1. まずは Mac 単体ですぐ試す（アカウント不要・ローカルモード）

初回は Supabase を接続しなくても、Mac ローカルモードですぐ動作・UIを確認できます（あとからボタン1つで Supabase へ移行可能）。

```bash
export PATH="/Users/miurakazuki/.nodebrew/current/bin:$PATH"
cd /Users/miurakazuki/Desktop/desktop-app/english-words
npm run install:all
npm run dev:desktop
```

1. 起動した管理画面で英単語と日本語訳をいくつか登録（`Enter` キーで連続登録、または「まとめてコピペ登録」）。
2. 右上の **「今すぐ5単語を通知」** をクリックすると、画面右上に5組×2行＋チェックボタン付きの通知カードが表示されます。
3. カードは自分で **「×」** を押すまで表示され続けます。単語左側の丸ボタンを押すと即チェック済みになり、次回以降は出題されなくなります。

---

## 2. Supabase セットアップ（無料枠・クレカ不要）

Mac と iPhone をリアルタイム同期するためのクラウド DB を用意します。

1. [Supabase](https://supabase.com/) に無料登録し、新規プロジェクトを作成（リージョンは **Northeast Asia (Tokyo)** 推奨）。
2. 左メニュー **SQL Editor** を開き、[`supabase/migrations/001_init.sql`](./supabase/migrations/001_init.sql) の内容をすべて貼り付けて **Run** を実行。
3. 左メニュー **Authentication** で以下を設定（自分専用の1アカウントに限定）：
   - **Sign In / Providers → Email**：`Allow new users to sign up`（新規登録）を **OFF** にして保存。
   - **Users → Add user → Create new user**：ご自身のメールアドレスとパスワードを作成（`Auto Confirm User` を **ON**）。
4. 左メニュー **Project Settings → Data API / API Keys** から以下を控えます：
   - **Project URL**（例: `https://xxxxxxxxxxxx.supabase.co`）
   - **anon / publishable key**
5. Mac アプリの **「設定・同期」** タブに上記とメールアドレス・パスワードを入力して **「接続してログイン」** を押します。
   - ローカルモードで登録していた単語がある場合は、ログイン直後に表示される **「Supabaseへ移行」** ボタンでクラウドへ移せます。

---

## 3. iPhone 用 PWA の公開（GitHub Pages・無料）

### 3-1. Web Push 用の鍵（VAPID）を生成する

```bash
export PATH="/Users/miurakazuki/.nodebrew/current/bin:$PATH"
npm run vapid:generate
```

出力される以下2つをメモします（**`VAPID_KEYS_JSON` は秘密鍵のため Git にコミットしないこと**）：
- `VITE_VAPID_PUBLIC_KEY`（GitHub Secrets 用）
- `VAPID_KEYS_JSON`（Supabase Edge Function Secret 用）

### 3-2. GitHub Pages で公開する

1. `english-words` ディレクトリを GitHub リポジトリに push します（ブランチ名 `main`）。
2. GitHub リポジトリの **Settings → Pages** を開き、Source を **GitHub Actions** に設定。
3. **Settings → Secrets and variables → Actions → New repository secret** で以下の 3 つを登録：
   - `VITE_SUPABASE_URL`：Supabase の Project URL
   - `VITE_SUPABASE_ANON_KEY`：Supabase の anon key
   - `VITE_VAPID_PUBLIC_KEY`：手順 3-1 で生成した公開鍵
4. **Actions** タブから `Deploy iPhone PWA to GitHub Pages` を実行（または `main` への push で自動実行）。
5. 公開された URL（`https://<GitHubユーザー名>.github.io/<リポジトリ名>/`）を **iPhone の Safari** で開きます。
6. Safari 下部の **「共有（□↑）」→「ホーム画面に追加」** をタップ。
7. **ホーム画面に追加されたアイコンからアプリを起動**し、Mac と同じメール・パスワードでログイン → **「iPhoneプッシュ通知をONにする」** をタップして通知を許可します。

> **iOS の仕様メモ**：iPhone の Web Push 通知は「ホーム画面に追加したアプリ」からのみ有効化できます（通常の Safari タブでは通知許可ボタンが動きません）。

---

## 4. 毎時同時プッシュ（Edge Function + `pg_cron`）を有効化する

1. [Supabase CLI](https://supabase.com/docs/guides/cli) でログイン＆プロジェクト紐付け：
   ```bash
   npx supabase login
   npx supabase link --project-ref <YOUR_PROJECT_REF>
   ```
2. Edge Function の環境変数（Secrets）を設定：
   ```bash
   npx supabase secrets set VAPID_KEYS_JSON='<手順3-1のVAPID_KEYS_JSON>'
   npx supabase secrets set VAPID_SUBJECT='mailto:<ご自身のメールアドレス>'
   npx supabase secrets set CRON_SECRET='<任意の長いランダム文字列>'
   ```
3. Edge Function をデプロイ：
   ```bash
   npx supabase functions deploy dispatch-notifications --no-verify-jwt
   ```
4. Supabase Dashboard の **Database → Extensions** で **`pg_cron`** と **`pg_net`** を有効化。
5. [`supabase/migrations/002_cron_setup.sql`](./supabase/migrations/002_cron_setup.sql) 内の `<YOUR_PROJECT_REF>` と `<YOUR_CRON_SECRET>` を書き換え、SQL Editor で 1 回実行。
6. 動作確認：Mac アプリで **「今すぐ5単語を通知」** をクリックし、Mac 画面右上のポップアップと iPhone のプッシュ通知が同時に届くこと・片方でチェックするともう片方にも反映されることを確認します。

---

## 5. Mac アプリを `.app` 化して常駐させる（ログイン時自動起動）

```bash
export PATH="/Users/miurakazuki/.nodebrew/current/bin:$PATH"
npm run package:desktop
```

生成された `apps/desktop/out/English Words-darwin-arm64/English Words.app` を `/Applications` フォルダへ**移動**し、`out/` フォルダを削除します。

```bash
# 既にインストール済みの場合は、先にメニューバーの「En」→「English Words を終了」で終了しておく
rm -rf "/Applications/English Words.app"
mv "apps/desktop/out/English Words-darwin-arm64/English Words.app" /Applications/
rm -rf apps/desktop/out
```

`/Applications/English Words.app` を起動すると、次回 Mac ログイン時からメニューバー（`En`）に自動常駐します。

> **注意**：`out/` 内のアプリを残したままにすると、同じ名前のアプリが2つ存在する状態になり、Spotlight などで「English Words」が2件表示されます。`out/` は `npm run package:desktop` でいつでも再生成できるため、移動後は削除してください。
