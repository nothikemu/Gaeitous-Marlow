# Verification record

Checked on 2026-11-27 on Windows 11 with Node 26.7. These were manual smoke checks. The repository has no automated
test suite.

## Checked

| Area | What was observed |
|---|---|
| Types | `npm run typecheck` passed (TypeScript 7.0.2) |
| Dependencies | `npm audit` reported 0 vulnerabilities |
| Chat and approvals (simulation) | Preview shown; "yes" did not approve; an approval worked once; rejection and expiry did nothing |
| Texts (simulation) | One-time code approval; approval by id refused; wrong sender and duplicates ignored; STOP and START |
| Jobs (mock worker) | Completion, write approval, cancel, resume, and failure after a daemon restart |
| Pause and schedules | Paused jobs waited; a reminder fired; an unconfigured proactive text was blocked |
| Local API | Missing token, wrong token and foreign Host header returned 401 |
| Webhooks (locally signed requests) | Bad signature and tampered body 403; replays, strangers and a reused relay ticket refused |
| Oversized webhook body | Connection closed (no HTTP 413 is returned) |
| Terminal UI | Rendered and driven through in-memory streams without errors |
| Windows speech | Text synthesised to a file was transcribed back correctly |
| Export, deletion, logs | Export refused to overwrite; deletion cleared data; logs held no message text, token or full number |
| Live chat adapter | A tool round trip against an Anthropic-compatible local gateway serving a non-Claude model |
| Live worker | Same gateway: a read outside the job folder was blocked and nothing was written before approval |

## Not checked

- Claude through Anthropic's API, including refusal fallbacks.
- Composio with a real project key.
- Twilio: no real text, call or delivery report.
- Microphone recording, speaker playback and the cloud speech adapter.
- Keyboard use of the terminal UI in a real terminal window.
- Node versions other than 26.

## Suggested next checks

1. Add `ANTHROPIC_API_KEY`, send a chat message that uses a tool, then run one delegated job.
2. Press Ctrl+R in the UI and check the transcript.
3. Add a Composio key, connect one app and run a read.
4. With a Twilio test setup and a tunnel, send one text to the assistant's number before enabling live replies.
