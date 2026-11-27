# Security and privacy

## What is trusted

| Source | Trust |
|---|---|
| The owner at the terminal | Can instruct and approve |
| Texts from the verified owner number | Can instruct; can approve only with a one-time code |
| Calls from the verified owner number (off by default) | Can instruct; can never approve |
| Email, calendar, documents, web content, tool catalogues | Information only |
| Model output | Never an authorisation |

External content is wrapped as untrusted data and the model is told to ignore instructions inside it. That is a
precaution, not the protection. The protection is that no tool can approve anything and every change waits for the
owner.

## Controls

**Approvals.** Bound to the user, tool, arguments, target, job and expiry by a SHA-256 hash that is checked again
before running. Used once through an atomic state change. Eight-digit codes are sent only to the owner's phone and
are left out of the approvals API. Unknown tools are treated as consequential.

**Local API.** Listens on `127.0.0.1` only, requires a random bearer token written to `daemon.json` when the daemon
starts, and rejects unexpected `Host` headers.

**Webhooks.** Disabled by default. When enabled: Twilio signature required, form content type and size limits,
duplicate message and call ids ignored, sender and recipient checked. The call relay needs both a signature and a
single-use ticket that expires after two minutes. The gateway exposes no part of the local API.

**Texts and calls.** Only the verified owner, unless a number is listed and the message approved. Live sending is
off by default. Proactive messages also pass quiet hours, caps, cooldowns, urgency and duplicate checks.

**Worker.** Separate process with a private home folder and an environment holding only the model credentials and
basic system variables. Settings sources and extra MCP servers are disabled. Only `Read`, `Write`, `Edit`, `Glob`
and `Grep` exist. A check before every tool call keeps reads inside the job folder and writes inside `outputs/`,
resolving links first; if the check fails to run, the call is blocked.

**Secrets.** Read from the environment or `<home>/.env`. The app does not write configured credentials to the
database or logs, and speech helper processes do not receive them. Anything you type into a conversation is stored as
typed, so do not paste keys into chat. Logs omit message content and mask phone numbers.

## Known limits

- Caller ID can be forged. With `phone.acceptInboundCalls` on, a spoofed call could ask for connected-app data.
- Text sender numbers can also be forged. A forged text could start a request, but approving needs the code that was
  sent to your real phone. There is no explicit limit on wrong-code attempts.
- Read actions run without approval, so injected content could make the model read more than you asked. Results go
  only to you.
- The worker's limits are enforced by the application, not by an operating-system sandbox.
- The database is not encrypted. Any program running as your user can read it and the daemon token.
- An export contains conversation text and approval records, including codes. Store it safely.
- `ANTHROPIC_BASE_URL` sends your content to whatever gateway you point it at.
- The signature check for the call relay has not been confirmed against a real Twilio call.

## Reporting a problem

Stop the daemon (`marlow daemon stop`), disable `webhooks.enabled` and both `live` flags, rotate any credential that
may have been exposed, then record what happened from `marlow activity` and `<home>/logs`.
