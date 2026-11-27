# Architecture

Marlow is one program for one owner. It runs as a few local processes that share a single SQLite database.

## Goals and constraints

- Terminal first, with typed and push-to-talk input in the same conversation.
- Work keeps going after the terminal window closes.
- Nothing that changes the outside world happens without the owner's approval.
- Everything works in simulation without credentials, and never claims a simulated action was real.
- No infrastructure beyond what a single user needs.

## Processes

```mermaid
flowchart LR
  UI[Terminal UI] -->|localhost + token| D
  CLI[Command line] -->|localhost + token| D
  TW[Twilio] -->|signed HTTPS via your tunnel| G[Webhook gateway]
  G --> D[Daemon]
  D --> O[Orchestrator]
  O --> LLM[Claude or simulator]
  O --> P[Policy and approvals]
  P --> APPS[Composio or simulator]
  P --> PH[Twilio or simulator]
  D --> Q[Job queue]
  Q -->|IPC| W[Worker process]
  W --> SDK[Claude Agent SDK]
  D --> S[Scheduler]
  D --- DB[(SQLite)]
```

| Process | Started by | Lifetime | Listens on |
|---|---|---|---|
| Daemon | `marlow daemon start`, or opening the UI | Until stopped | `127.0.0.1:4747` |
| Webhook gateway | Inside the daemon, only when enabled | With the daemon | `127.0.0.1:4748` |
| Terminal UI and CLI | You | Until closed | nothing |
| Worker | The job queue, one per job | One job | nothing (IPC only) |
| Speech helpers | UI or CLI, on demand | One recording or utterance | nothing |

## Source layout

| Folder | Responsibility |
|---|---|
| `src/core` | Conversation routing, the orchestrator, the assistant's tools, provider wiring |
| `src/policy` | Action classification, approvals, notification rules and dispatch |
| `src/providers` | Claude, Composio, Twilio and speech adapters, each with a simulated or unavailable form |
| `src/jobs` | Durable queue, worker process, file-scope rules |
| `src/proactive` | Reminders, daily brief, read-only app checks |
| `src/webhooks` | Twilio gateway and the sender checks it shares with the simulator |
| `src/daemon` | Local API, event stream, lifecycle |
| `src/storage` | Schema and every state transition |
| `src/tui` | Ink interface and text formatting |

## Provider interfaces

Core logic depends on the interfaces in `src/types.ts`: `LLMProvider`, `SpeechToTextProvider`,
`TextToSpeechProvider`, `TelephonyProvider`, `ConnectedAppsProvider` and `NotificationPolicy`. Storage is the
`Store` class. The worker contract is the pair of message types `ToWorker` and `FromWorker` in
`src/jobs/worker.ts`.

To add a provider, implement the interface under `src/providers` and choose it in `src/core/context.ts` (speech is
chosen in `src/providers/speech/index.ts`). Report `status()` honestly: `live`, `simulated` or `off`.

## One request, end to end

1. A message arrives from the terminal, voice, a text or a call. It is stored as an event first. A repeated
   provider event id is ignored.
2. Events are processed one at a time per conversation.
3. Owner commands (`pause`, `status`, `approve <code>` and similar) are handled without a model.
4. The orchestrator loads recent messages from that conversation only and asks the model, offering a small fixed
   tool list. Connected-app tools are discovered at run time instead of being sent on every turn.
5. Each tool call is validated, classified and either run (reads) or turned into an approval.
6. The application, not the model, appends the exact approval preview.
7. The reply is stored and returned to the channel it came from.

The tool loop is bounded by `llm.maxToolSteps`, `llm.maxTokens` and `llm.timeoutSeconds`.

## State machines

```mermaid
stateDiagram-v2
  [*] --> queued
  queued --> starting
  queued --> cancelled
  starting --> running
  running --> waiting_approval
  waiting_approval --> running
  running --> completed
  running --> failed
  running --> cancelled
  failed --> queued: resume
  cancelled --> queued: resume
```

`starting` and `waiting_approval` can also fail or be cancelled. Every transition and progress note is kept in
`job_transitions`.

```mermaid
stateDiagram-v2
  [*] --> pending
  pending --> approved
  pending --> rejected
  pending --> expired
  approved --> executed
  approved --> failed
```

## Recovery

| Interrupted thing | After restart |
|---|---|
| Queued job | Stays queued |
| Starting, running or waiting job | Marked failed with instructions to resume |
| Event not yet processed | Processed |
| Event half processed | Marked failed and not repeated |
| Text or call being sent | Marked `unknown` and never retried |
| Pending approval for a stopped job | Expired |

## Decisions and trade-offs

| Decision | Why | Cost |
|---|---|---|
| Node runs TypeScript directly | No build step to go stale | Limited to erasable TypeScript syntax |
| Built-in `node:sqlite` | No native module to compile | Needs a recent Node |
| Composio SDK execution, not MCP | Every call passes the app's own policy gate | Tool discovery is implemented here |
| Twilio ConversationRelay for calls | Twilio handles call audio; the app exchanges text | Requires Twilio's AI/ML addendum and a public address |
| Approvals executed from stored arguments | What you approved is what runs | A changed request needs a new approval |
| Worker limits in application code | Works on Windows without extra tooling | Not an operating-system sandbox |
