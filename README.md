# VC-Recording

Discord ボイスチャンネル連続録音セルフボット（高性能・本番向け）

対象VCに常駐し、通常ユーザーが入室した瞬間から退室するまで連続PCM録音 → MP3変換 → Webhook送信を行う。

## 必要環境

- Node.js 20.18 以上
- ffmpeg（PATHに通っていること）
- Discord ユーザートークン（ボットトークン不可）

## セットアップ

```bash
npm install
```

環境変数を設定（必須。コードへの直書きは不可）：

```bash
export DISCORD_TOKEN="ユーザートークン"
export GUILD_ID="サーバーID"
export CHANNEL_ID="ボイスチャンネルID"
export WEBHOOK_URL="https://discord.com/api/webhooks/..."
```

任意設定：

```bash
export BITRATE=192k
export LOG_LEVEL=info          # debug | info | warn | error
export MIN_DURATION_S=2
export MAX_SESSION_MS=21600000 # 6時間
export UPLOAD_CONCURRENCY=2
export RECORDINGS_DIR=./recordings
```

ルートに `.env` ファイルを置く方式でもよい（依存なしで自前読み込みする。本物の環境変数が優先）。

## Katabump で動かす場合

1. `index.js` / `package.json` / `package-lock.json` をサーバーのルートに上書きする（`node_modules` はアップロードしない）
2. Files で `node_modules` フォルダがあれば削除する
3. ルートに `.env` を作り、必須4項目を書く
4. Restart する（起動時に `npm install` が自動で走り、`opusscript` 等が入る）

`Cannot find module 'opusscript'` が出る場合は 1〜2 ができていない。代替として Startup タブの **ADDITIONAL NODE PACKAGES** に `opusscript tweetnacl` を入れてもよい。

## 起動

```bash
npm start
```

必須の環境変数が1つでも欠けていると、ログインせずに理由を表示して終了する。

## ユーザートークン対応

- 変数名は `DISCORD_TOKEN` / `USER_TOKEN` / `TOKEN` のどれでも可
- ルートの `token.txt` の1行目からも読める（環境変数が優先）
- 前後の空白・改行・引用符、`Bot ` / `Bearer ` 接頭辞は自動で取り除く
- `mfa.` で始まるトークンにも対応
- `GUILD_ID` / `CHANNEL_ID` はチャンネルURL（`https://discord.com/channels/ギルドID/チャンネルID`）を貼っても自動で抜き出す
- 無効なトークンはリトライせず、理由を表示して終了する。通信エラー時は最大5回まで自動リトライ
- トークンが変わる条件：パスワード変更・全デバイスからログアウトすると旧トークンは無効になる。その場合は新しいトークンを取り直す

## 動作概要

- 指定VCに常駐（キック・移動されても自動再参加、再試行はループ＋指数バックオフ）
- 通常ユーザーが入室した瞬間に連続録音開始
- 退室した瞬間に録音終了 → MP3化 → Webhook送信
- MP3が約24MBを超える場合は約9分ごとに分割して送信
- 送信に失敗したMP3は `recordings/` に残し、パスをログに出す（PCMは削除）
- ボットおよび自分自身は録音対象外
- 録音中・変換待ちの一時PCMファイルは自動掃除の対象外
- 古い一時PCMファイルを自動削除
- SIGINT / SIGTERM で安全に終了

## セキュリティ注意

- 旧版は Webhook URL がコードに直書きされていた。**その Webhook は漏洩済みとして削除し、新しく発行し直すこと。** コードから消しても Git 履歴には残る。
- トークンと Webhook URL は環境変数でのみ渡し、リポジトリに含めない（`.env` は `.gitignore` 済み）。

## 注意

- セルフボットはDiscordの利用規約に違反します。自己責任で使用してください。
- ユーザートークンが必要です（ボットトークンでは動作しません）。
