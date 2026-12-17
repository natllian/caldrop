# CalDrop

Text a flyer photo, flight or chat screenshot, forwarded email, voice note, or quick message to **CalDrop** and get back a ready-to-add `.ics` calendar card right in your chat — no Google Calendar OAuth or extra app needed.

Built for [Photon 2.0](https://photon.codes) across **iMessage, Telegram, SMS, and email**.

## What it does

- **Multimodal input:** Reads event posters and iPhone photos (HEIC is converted to JPEG), ticket/itinerary screenshots, voice transcripts, forwarded emails (including subject + attachments), and plain text.
- **Native calendar cards:** Compiles strict RFC 5545 `.ics` files (`text/calendar`) deterministically in TypeScript — proper UTF-8 75-octet line folding, time zones, all-day exclusive dates, reminders (`VALARM`), recurrence rules (`RRULE`) with tzdata `VTIMEZONE` rules so repeating events keep their local time across daylight saving, and multi-event bundles.
- **Tap-to-update follow-ups:** Reply *"move it to Friday 4pm"* or *"cancel the coffee"* and CalDrop sends a new `.ics` with the same `UID` and a higher `SEQUENCE`, so opening it updates or cancels your event. It can change only events it sent in the chat's last 20 messages; for an older one it says so, and you edit it in your calendar app. No database required.
- **Model access** — Set `OPENROUTER_API_KEY` to use OpenRouter. If you leave it blank on Vercel, CalDrop uses your team's [AI Gateway credits](https://vercel.com/docs/ai-gateway/pricing). The team needs a [valid payment method](https://vercel.com/docs/ai-gateway/getting-started) even for free credits. On Railway or locally, set either `OPENROUTER_API_KEY` or `AI_GATEWAY_API_KEY`.

If neither key is set on Railway, the agent stays online and replies with a setup reminder. Add `OPENROUTER_API_KEY` or `AI_GATEWAY_API_KEY` in the Railway service variables and redeploy.

## How it works

1. `POST /photon/webhook` verifies the Standard Webhooks signature on the raw body, responds `204` immediately (`webhook.ping` succeeds in milliseconds), and processes the message in the background (`waitUntil` on Vercel).
2. CalDrop answers only people who text it one-to-one; group chats are ignored. Sender authorization (`PHOTON_ALLOWED_USERS` / `ALLOWED_SENDERS`) runs before read receipts, attachment downloads, or model calls. Email auto-replies and non-human messages are ignored.
3. Images (up to 10 MiB each, up to 4 per message) are downloaded through `@photon-ai/api`, paired with the text of the chat's last 20 messages (each cut to 1,000 characters), and sent to a vision-capable model using strict Zod structured output.
4. `src/ics.ts` compiles the validated event JSON into a standards-compliant `.ics` file, uploads it via Photon, and replies with a plain-text summary and the `.ics` attachment: one message on email and SMS, and on iMessage and Telegram the summary followed by the file.

WhatsApp Business isn't supported: Photon sends only text there, so the `.ics` card can't be delivered.

## Who can use it

On a shared iMessage line, Photon fills `PHOTON_ALLOWED_USERS` with the phone numbers paired with your project, and only they get answers. On a dedicated iMessage line, Telegram, SMS, or email, Photon leaves `PHOTON_ALLOWED_USERS` empty, so **anyone who messages CalDrop gets an answer**. Each answer uses your model credits, and on SMS each reply is a paid MMS. To limit it to you and people you choose, set `ALLOWED_SENDERS` to a comma-separated list of phone numbers and email addresses.

## Data flow and privacy

The new message, its images, and the text of the chat's last 20 messages are sent only to your model provider (Vercel AI Gateway, or OpenRouter when `OPENROUTER_API_KEY` is set) and back through Photon's API. Nothing is stored in a database or sent to any analytics service.

## Environment variables

| Variable | Required | Default | Description |
| --- | --- | --- | --- |
| `PHOTON_PROJECT_ID` | Yes | — | Photon project ID (`pho_prj_…`). |
| `PHOTON_API_KEY` | Yes | — | Photon project API key (`project:read`, `project:write`). |
| `PHOTON_WEBHOOK_SECRET` | Yes | — | Standard Webhooks signing secret (`whsec_…`). |
| `PHOTON_API_URL` | No | `https://api.photon.codes` | Photon API origin (no `/v1`). |
| `PHOTON_ALLOWED_USERS` | No | — | Comma-separated or JSON array of owner handles (filled in by Photon on shared iMessage lines). |
| `ALLOWED_SENDERS` | No | — | Extra allowed phone numbers (E.164) or emails. Empty with an empty `PHOTON_ALLOWED_USERS` answers everyone. |
| `OPENROUTER_API_KEY` | Off Vercel without an AI Gateway key | — | Sends model calls to OpenRouter. Leave blank on Vercel to use your team's AI Gateway. |
| `AI_GATEWAY_API_KEY` | Off Vercel without OpenRouter | — | Authenticates requests to Vercel AI Gateway on Railway or locally. |
| `DEFAULT_TIMEZONE` | No | `UTC` | Default IANA time zone (e.g. `America/Los_Angeles`, `Asia/Shanghai`). |
| `MODEL` | No | `openai/gpt-5-mini` | Vision-capable model ID. |

## Run it yourself

You need Node.js 24 or later, a Photon project with a channel connected, the [Photon CLI](https://photon.codes/docs/beta/cli/installation), and an AI Gateway or OpenRouter API key. Run every command in this repository's directory.

1. Install the locked dependencies:

   ```sh
   npm ci
   ```

2. Copy `.env.example` to `.env`. Fill in `PHOTON_PROJECT_ID`, and `AI_GATEWAY_API_KEY` or `OPENROUTER_API_KEY`. Create a project API key for `PHOTON_API_KEY`:

   ```sh
   photon project api-key create --name caldrop --permission project:read --permission project:write --project <project-id>
   ```

3. Build and start the server:

   ```sh
   npm run build
   npm start
   ```

   It listens on `0.0.0.0` port 3000, or on `PORT` if you set it.

4. Photon delivers messages to `/photon/webhook`, so the server needs a public HTTPS address: your server's own, or a tunnel you trust in front of port 3000. Point a webhook at that address:

   ```sh
   photon project webhook create --name caldrop --url https://<your-address>/photon/webhook --api-version 2026-07-01 --event message.received --project <project-id>
   ```

   Put the signing secret it prints in `PHOTON_WEBHOOK_SECRET`, then restart the server. Photon shows the secret only once.

5. Text your line a flyer photo or "Coffee with Felix tomorrow 3pm at Blue Bottle".

To run it in a container instead:

```sh
docker build -t caldrop .
docker run --env-file .env -p 3000:3000 caldrop
```

### Local dry-run without a webhook

Test extraction and `.ics` generation directly against local images or text, with only a model key in `.env`:

```sh
npm run try -- --text "Coffee with Felix tomorrow 3pm at Blue Bottle" --tz America/Los_Angeles
npm run try -- --image ./poster.jpg --tz Asia/Shanghai --followup "Move it to Friday 4pm"
```

Double-click the generated `.ics` file to preview it in Apple Calendar or any calendar app.

## License

[MIT](./LICENSE)
