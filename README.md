# Marlow

A private, single-user, terminal-first assistant: typed and push-to-talk conversation, a background daemon,
connected apps through Composio, a dedicated phone number through Twilio, and delegated work through the Claude
Agent SDK. Everything that changes the outside world waits for your approval.

**It starts in simulation mode.** Nothing is sent, called or changed until you turn that off, add credentials
and, for texts and calls, switch on the separate live flags.

## Documentation

| Document | Contents |
|---|---|
| This README | Install, commands, provider setup, approvals, data and costs |
| [Architecture](docs/architecture.md) | Processes, source layout, request flow, state machines, recovery, trade-offs |
| [Security and privacy](docs/security.md) | Trust model, controls and known limits |
| [Verification record](docs/verification.md) | What has been checked and what has not |

## What is live, simulated or unfinished

"Checked" means it was run on this project's build machine (Windows 11, Node 26) by hand. There is no
automated test suite.

| Capability | Without credentials | Live path | Checked |
|---|---|---|---|
| Terminal UI, daemon, jobs, approvals, schedules, storage | Real | Real | Yes |
| Chat | Rule-based simulator (not a model) | Claude Messages API | Tool round trip checked against an Anthropic-compatible local gateway with a non-Claude model. **Not checked against Anthropic.** |
| Background worker | Mock | Claude Agent SDK | Folder limits and write approval checked the same way. **Not checked with Claude.** |
| Connected apps | Invented sample data | Composio sessions | Compiles against `@composio/core`. **Never run with a Composio key.** |
| Texts | Recorded, never sent | Twilio | Signature, replay and sender checks verified with locally signed requests. **Never sent through Twilio.** |
| Calls | Simulated turns | Twilio ConversationRelay | Webhook and relay socket verified locally. **No real call has been made.** |
| Voice input and output | Windows built-in speech | Optional OpenAI-compatible service | Windows speech-to-file and transcription checked. **Microphone recording, speaker playback and the cloud adapter not checked.** |
| App event callbacks (Composio triggers) | `marlow simulate event` | none | **Not built.** Use scheduled app checks. |

## Install and run

Requires Node 24 or later (it runs the TypeScript sources directly) and, for built-in speech, Windows.

```powershell
git clone https://github.com/nothikemu/Gaeitous-Marlow.git
cd Gaeitous-Marlow
npm install
node bin/marlow.js                 # opens the terminal UI and starts the daemon
npm link                           # optional: puts the `marlow` command on your PATH
```

```powershell
marlow daemon start | stop | restart | status
marlow status                      # provider status; secret values are never shown
marlow chat "delegate: summarise my notes"
marlow approvals
marlow approve apr_xxxxxxxxxx
marlow help                        # every command, with examples
npm run typecheck
```

## How it fits together

```
terminal UI ─┐                       ┌─ Claude Messages API (or simulator)
CLI ─────────┤  localhost + token    ├─ policy ─ approvals ─ Composio
             ▼                       │
           daemon ── orchestrator ───┼─ notification policy ─ Twilio
             ▲          │            ├─ job queue ─ worker process (Agent SDK)
Twilio ── webhook gateway            └─ scheduler
                        SQLite
```

One modular program. Provider-specific code is confined to `src/providers`; the interfaces are in `src/types.ts`.

### Daemon and terminal lifecycles

The daemon owns conversations, jobs, approvals and schedules. The terminal UI only displays them. Leaving the
UI (Esc, Ctrl+C, `/quit`) changes nothing. Stopping the daemon fails any running job with an explanation; queued
jobs survive and failed ones can be queued again with `marlow jobs resume <id>`. A request or text that was
half processed during a crash is marked failed and **not** repeated, so nothing is sent twice. A send that was in
flight is marked `unknown` and never retried.

The daemon does not start itself when Windows starts.

### Conversations

Terminal and voice use the selected conversation (`/new`, `/switch`). Texts and calls share the `phone`
conversation. Schedules and app events go to `updates`. Each message shows its channel.

## Configuration

```powershell
marlow config init     # writes ~/.marlow/config.json and ~/.marlow/.env
marlow config check
```

Secrets go only in `~/.marlow/.env` (or the environment); settings go in `config.json`. Set `MARLOW_HOME` to use a
different folder. Restart the daemon after editing either file. `config.example.json` shows every setting and its
safe default.

### Claude

Set `ANTHROPIC_API_KEY` (an API key from the Claude Console). A claude.ai subscription login is deliberately not
used. Chat uses `claude-opus-5-5` with effort `medium`; change `llm.model` / `llm.effort`. Against Anthropic's API
the adapter also enables server-side refusal fallbacks (`fallbacks: "default"`), which may answer with another
Claude model when a request is declined. The worker model is `jobs.model`.

`ANTHROPIC_BASE_URL` points both at an Anthropic-compatible gateway. Your text then goes wherever that gateway
sends it, and `marlow status` says so.

### Composio

Set `COMPOSIO_API_KEY`, set `"simulation": false`, and list allowed toolkits in `apps.toolkits`
(default `gmail`, `googlecalendar`). Then:

```powershell
marlow apps connect gmail      # prints a Composio Connect Link to open in your browser
marlow apps list               # connected, disconnected, expired or unavailable
marlow apps disconnect gmail
```

The session is created for a random internal user id, never your email. OAuth tokens stay with Composio.

### Speech

Default on Windows: built-in voices and recogniser, offline, no key. Windows dictation makes mistakes, which is
why a transcript is shown for you to check before it is sent. For better quality set `SPEECH_API_KEY` (and
optionally `SPEECH_BASE_URL`) for any service with OpenAI's `/audio/transcriptions` and `/audio/speech`
endpoints. Persona (`assistant`) and voice (`voice.voiceId`, `voice.rate`) are configured separately.

The microphone is on only between the first and second Ctrl+R (or during `marlow listen`), with a visible
indicator. Audio is written to a temporary file, transcribed and deleted. A crash mid-recording could leave a file
in `~/.marlow/tmp`.

### Phone (Twilio)

1. Buy a number for the assistant. In `config.json` set `phone.assistantNumber` and `phone.ownerNumber`.
2. Put `TWILIO_ACCOUNT_SID` and `TWILIO_AUTH_TOKEN` in `.env`.
3. Set `"simulation": false`, then `live.sms` and/or `live.calls` to `true`. Both default to `false`.

Only the verified owner number is contacted. Another number must be listed in `phone.allowedRecipients` **and**
each message approved.

**This inbox is the assistant's dedicated number only.** Marlow cannot read the SMS or iMessage inbox on your own
phone. That would need a supported, authorised connector or a separate platform-specific integration, and none is
included.

Countries and carriers add their own rules (for example US 10DLC registration for application-to-person SMS).
Check them with Twilio before relying on delivery.

### Webhook hosting

Twilio cannot reach a laptop. Inbound texts, delivery reports and conversational calls need a public HTTPS address
that **you** set up (a tunnel such as one you run yourself, or an always-on host) forwarding to
`127.0.0.1:4748`. Marlow never publishes anything on its own.

```json
"webhooks": { "enabled": true, "publicBaseUrl": "https://your-address.example" }
```

In the Twilio console point the number at:

- Messaging webhook: `https://your-address.example/twilio/sms` (POST)
- Voice webhook: `https://your-address.example/twilio/voice` (POST)

Delivery reports use `/twilio/status` automatically. The gateway serves only these paths; every request must carry
a valid Twilio signature. The daemon's own API is separate, local-only and token protected. Do not forward it.

Conversational calls use ConversationRelay, which requires accepting Twilio's AI/ML features addendum in the
console. Without a gateway, an outgoing call is a one-way spoken notice. Calls are not recorded.

Incoming calls are refused unless `phone.acceptInboundCalls` is `true`. **Caller ID can be forged**: anyone who
spoofs your number on an accepted call could ask the assistant to read connected-app data. Approvals are never
accepted by voice.

## Approvals

| Class | Examples | Default |
|---|---|---|
| Read | search mail, list events | runs |
| Draft | local draft | runs, labelled DRAFT |
| App draft | creating a draft in Gmail | approval (`apps.approveDrafts`) |
| Reversible write | create or update, start a job | approval |
| Consequential write | send, delete, share, pay, text or call | approval |

An approval shows the exact action, target and content, is tied to those exact arguments and an expiry (10 minutes),
and works once. "Yes" or "sure" approves nothing. By text, reply `APPROVE <code>` from your number with the
one-time 8-digit code. A tool that cannot be classified is treated as consequential. If an approved action fails it
is not retried.

Text commands: `STATUS`, `HELP`, `PAUSE`, `RESUME`, `QUIET ON`, `QUIET OFF`, `STOP`, `START`.

## Background jobs

`delegate: …` (needs approval) or `marlow jobs create "…"` (you typed it, so it queues directly).

- Separate process and folder (`~/.marlow/workspaces/<id>`).
- Tools: Read, Write, Edit, Glob, Grep. No shell, no web tools. Reads stay in the folder; writes only in `outputs/`.
- Input files are **copies**, and only from folders in `jobs.inputRoots` (empty by default).
- The worker gets the Claude key and basic system variables only, with a private home folder, so your own Claude
  settings and login are not used.
- Limits: `jobs.timeoutMinutes`, `jobs.maxTurns`, `jobs.maxBudgetUsd`.
- `jobs.approvalRules: "ask_before_write"` asks you before each write.
- Nothing is merged, published, deployed, sent or deleted for you.

These limits are enforced by the application's tool checks, not by an operating-system sandbox.

## Proactive behaviour

Off until you add a schedule.

```powershell
marlow schedules add daily-brief 08:30
marlow schedules add reminder 2026-12-01T09:00 "send the report"
marlow schedules add app-check GMAIL_FETCH_EMAILS 30      # read-only tools, 15 minutes minimum
marlow schedules remove <id>
marlow pause | resume
marlow quiet on | off
marlow notifications
```

Terminal notices always appear for schedules you created. Texts need `--channel sms` **and**
`notifications.proactive`; calls also need `notifications.allowProactiveCalls`. Quiet hours
(22:00 to 07:00), daily caps (5 texts, 1 call), a 30 minute cooldown per topic, urgency thresholds, muted topics
and 24 hour duplicate suppression apply. Every notice says why it was sent. Daily brief and app-check notices are
`normal` urgency, so with the default call threshold (`urgent`) they never ring you.

Schedules run only while the daemon is running. A missed one runs once at the next start.

## Data, retention, export and deletion

Stored in `~/.marlow/marlow.sqlite`: conversations, events, approvals, jobs and their history, outbound attempts,
schedules and a short audit trail. It is **not encrypted**; protect your user account and disk. Nothing expires
automatically. Raw audio is not kept. Logs (`~/.marlow/logs`) hold no message text, secrets or full phone numbers.

```powershell
marlow export my-data.json            # never overwrites an existing file
marlow conversations delete <id>
marlow delete-data --yes              # keeps configuration and logs
```

What providers receive and keep (Anthropic, Composio, Twilio, a speech service) is governed by their terms.
Deleting local data does not delete theirs.

## Costs and limits

Live use is billed by each provider. Check current figures at the source:

- Claude: <https://platform.claude.com/docs/en/about-claude/pricing> (list price for `claude-opus-5-5` when this was
  written: $4 per million input tokens, $20 per million output)
- Twilio SMS and voice: <https://www.twilio.com/en-us/pricing>
- Composio: <https://composio.dev/pricing>

## Troubleshooting

| Symptom | Try |
|---|---|
| Daemon will not start | `marlow config check`; read `~/.marlow/logs/daemon.out`; change `daemon.port` if it is taken |
| "not configured" in status | add the key to `.env`, then `marlow daemon restart` |
| Texts show BLOCKED | `marlow activity` states the rule that blocked each one |
| No speech | `marlow transcribe file.wav` and `marlow say "test"`; text mode always works |
| Webhooks rejected | `publicBaseUrl` must match the address Twilio calls, exactly |
