# Telegram

Status: **outbound daily briefing — implemented. Inbound commands — not built.**

This document is the contract for JARVIS's Telegram channel. It is written for
the operator running JARVIS locally and for whoever builds the inbound half.

---

## What works today

Once a day, at a time you choose, JARVIS reads **today's calendar** and **your
unread mail** (subject and sender only — never bodies) and sends one plain-text
message to **one** private Telegram chat.

- Read-only. It changes nothing in Google and starts no work.
- Outbound HTTPS only. **No public URL, tunnel or webhook** is needed, so it
  works while JARVIS runs on your own machine.
- Off unless `TELEGRAM_BRIEFING_ENABLED` is exactly `true`. Any missing or
  invalid setting leaves the briefing off, logs the reason, and the API boots
  normally.

### Setup

1. In Telegram, talk to **@BotFather**, send `/newbot`, and keep the token it
   gives you. Use a bot of its own for JARVIS (see "One consumer per bot").
2. Send any message to your new bot, then find your numeric chat id (for
   example by opening `https://api.telegram.org/bot<TOKEN>/getUpdates` in your
   own browser and reading `message.chat.id`).
3. Put these in your own `.env` — never in the repository:

   ```
   TELEGRAM_BRIEFING_ENABLED=true
   TELEGRAM_BOT_TOKEN=<from BotFather>
   TELEGRAM_ALLOWED_CHAT_ID=<your numeric chat id>
   TELEGRAM_BRIEFING_USER_ID=<your JARVIS user id>
   TELEGRAM_BRIEFING_TIME=08:30
   TELEGRAM_BRIEFING_TZ=Asia/Kolkata
   ```

4. Connect Google in JARVIS (Integrations) for that user, then restart the API.
   The log line `telegram_briefing_started` confirms it is on;
   `telegram_briefing_disabled` names what is missing.

If Google is not connected, the briefing still arrives and says so for each
section instead of showing an empty calendar or inbox. A section that could not
be read is **never** reported as empty.

---

## Rules a change must not break

- **One chat, structurally.** `TelegramProvider.sendText` has no recipient
  parameter; every message goes to `TELEGRAM_ALLOWED_CHAT_ID`. Only a positive
  (private) chat id is accepted — a group or channel id is refused at start-up.
  Do not add a `chatId` argument.
- **The bot token is a secret.** Telegram puts it in the URL path, so
  `@jarvis/telegram` removes it from every error it raises, and the briefing
  logs only that message. Never log a URL, a request, or the config object.
  Never place the token in the repository, an audit row or a scheduled-task
  prompt.
- **Plain text only.** No `parse_mode`, no link previews. Subjects and titles
  come from other people; formatting them would let them shape or break the
  message.
- **Reads go through the one Google service.** The briefing calls
  `GoogleWorkspaceTaskService.executeTask` with `source: "jarvis"`, so Google
  permission checks, rate limits and audit rows apply. Do not call Google from
  the Telegram code directly.
- **Nothing is sent when draining.** The loop is tracked by the
  `ShutdownLifecycle` as an external-side-effect job and stops its timer when
  shutdown begins.
- **One send per local day.** The sent-day is held in memory, so a restart
  inside the send window after a send can send once more. A failed send is
  retried on the next check, up to two hours after the configured time.

### One consumer per bot

Telegram delivers a bot's incoming messages to **either** a webhook **or**
`getUpdates` polling, never both. Another tool listening on the same bot token
(for example an ElevenLabs agent's Telegram trigger) will take those messages.
Sending is unaffected, but give JARVIS its own bot before adding inbound.

---

## Inbound (future) — what is already decided

Not wired to anything. `parseUpdate` in `@jarvis/telegram` is the one place that
decides whether an incoming update is acceptable, and it is tested: only a **new
text message** in the **allowed private chat**, **from the allowed user**, and
**not from a bot**. Groups, channels, edits and callbacks are ignored.

When inbound is built it must follow the standing rules in `AGENTS.md`:

1. **Same path as the dashboard.** A Telegram message becomes a normal JARVIS
   chat turn (same orchestrator, tools and `ToolExecutor`). It gets no tool the
   dashboard does not.
2. **Writes are approved, not auto-run.** Anything that changes state outside
   JARVIS follows Plan → Explain → Confirm → Execute → Audit. A confirmation
   must come from an explicit tap (an inline button bound to the pending
   action's id), never from free text such as "yes", and never from a spoken
   turn.
3. **Hosting.** Locally: long-polling `getUpdates` with the allowlist above.
   Once hosted: a webhook with Telegram's `secret_token` header, verified in
   constant time, mounted before the JSON body parser like the WhatsApp one.
4. **Register it as an integration** (catalogue entry, id, and a connection test
   that really reaches Telegram, e.g. `getMe`) when it gains commands.
5. Mark-as-read and other mail changes need a Gmail write path first; today
   `packages/google-workspace/src/gmail-write.ts` only creates drafts and sends.
