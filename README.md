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

環境変数を設定（または `index.js` を直接編集）：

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
```

## 起動

```bash
npm start
```

## 動作概要

- 指定VCに常駐（キック・移動されても自動再参加）
- 通常ユーザーが入室した瞬間に連続録音開始
- 退室した瞬間に録音終了 → MP3化 → Webhook送信
- ボットおよび自分自身は録音対象外
- 参加失敗時は指数バックオフで再試行
- 古い一時PCMファイルを自動削除
- SIGINT / SIGTERM で安全に終了

## 注意

- セルフボットはDiscordの利用規約に違反します。自己責任で使用してください。
- ユーザートークンが必要です（ボットトークンでは動作しません）。
