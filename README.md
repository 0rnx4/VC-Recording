# VC-Recording

High-performance Discord voice channel continuous recorder (selfbot).

Records every non-bot user from the moment they join the target VC until they leave. Converts to MP3 and posts to a webhook.

## Requirements

- Node.js >= 20.18
- ffmpeg (in PATH)
- Discord user token

## Setup

```bash
npm install
```

Set environment variables (or edit `index.js`):

```bash
export DISCORD_TOKEN="your_user_token"
export GUILD_ID="guild_id"
export CHANNEL_ID="voice_channel_id"
export WEBHOOK_URL="https://discord.com/api/webhooks/..."
```

Optional:

```bash
export BITRATE=192k
export LOG_LEVEL=info          # debug | info | warn | error
export MIN_DURATION_S=2
export MAX_SESSION_MS=21600000 # 6h
export UPLOAD_CONCURRENCY=2
```

## Run

```bash
npm start
```

## Behavior

- Stays permanently in the target VC (auto-rejoin on kick/move)
- Starts continuous PCM recording the instant a normal user joins
- Stops and uploads when that user leaves
- Ignores bots and self
- Uploads MP3 to the configured webhook
- Exponential backoff on join failures
- Auto-cleans old temp PCM files
- Graceful shutdown (SIGINT / SIGTERM)

## Notes

- Selfbots violate Discord ToS. Use at your own risk.
- Requires a valid user token (not bot token).
