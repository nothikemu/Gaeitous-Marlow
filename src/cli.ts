import fs from "node:fs";
import path from "node:path";
import { configWarnings, defaultConfig, loadConfig } from "./config.ts";
import { api, runningStatus, startDaemonProcess, stopDaemonProcess } from "./daemon/client.ts";
import { APP_ROOT, ensureDirs, paths } from "./paths.ts";
import { createStt, createTts, discard, speakable, startRecording } from "./providers/speech/index.ts";
import { errorText, stripControl } from "./redact.ts";
import { formatActivity, formatApprovals, formatApps, formatJob, formatJobs, formatSchedules, formatStatus } from "./tui/format.ts";

const HELP = `marlow - your private, terminal-first assistant (starts in simulation mode)

Everyday
  marlow                                 open the terminal UI (starts the daemon if needed)
  marlow daemon start|stop|restart|status|run
  marlow status [--json]                 provider status; secret values are never shown
  marlow chat "message"                  one message, print the reply
  marlow conversations [list|new <title>|switch <id>|delete <id>]

Approvals and jobs
  marlow approvals
  marlow approve <id> | reject <id>      decide one exact, previewed action
  marlow jobs [list|show <id>|cancel <id>|resume <id>]
  marlow jobs create "objective" [--file <path>]... [--deliverable "..."]

Control
  marlow pause | resume
  marlow quiet on|off
  marlow notifications                   settings that govern texts and calls
  marlow schedules [list|remove <id>]
  marlow schedules add daily-brief 08:30 [--channel terminal|sms|call]
  marlow schedules add reminder 2026-12-01T09:00 "text"
  marlow schedules add app-check GMAIL_FETCH_EMAILS 30 [--args '{"max_results":3}']

Connected apps
  marlow apps [list|connect <toolkit>|disconnect <toolkit>]

Voice
  marlow say "text"                      speak with the configured voice
  marlow listen                          record until Enter, transcribe, send
  marlow transcribe <file.wav>

Simulation (never contacts anyone)
  marlow simulate sms "text" [--from +15550009999] [--id <event id>]
  marlow simulate call "text"
  marlow simulate event gmail "New message from Pat"

Data
  marlow activity                        recent events, outbound attempts, audit trail
  marlow export [file.json]
  marlow delete-data --yes
  marlow config init|path|check
  marlow help

Examples
  marlow daemon start
  marlow chat "delegate: summarise my meeting notes"
  marlow approvals
  marlow approve apr_1a2b3c4d5e
`;

function parse(argv: string[]): { words: string[]; flags: Record<string, string[]> } {
  const words: string[] = [];
  const flags: Record<string, string[]> = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (!arg.startsWith("--")) {
      words.push(arg);
      continue;
    }
    const name = arg.slice(2);
    const takesValue = !["yes", "json"].includes(name) && argv[i + 1] !== undefined && !argv[i + 1]!.startsWith("--");
    (flags[name] ??= []).push(takesValue ? argv[++i]! : "true");
  }
  return { words, flags };
}

const print = (text: string) => console.log(stripControl(text));
const enc = encodeURIComponent;

function need(value: string | undefined, usage: string): string {
  if (!value) throw new Error(`Usage: ${usage}`);
  return value;
}

async function listen(): Promise<void> {
  if (!process.stdin.isTTY) throw new Error("`marlow listen` needs an interactive terminal.");
  const config = loadConfig();
  const stt = createStt(config);
  if (!stt.status().ready) throw new Error(stt.status().detail);
  const recording = await startRecording(config.voice.maxRecordSeconds);
  print(`● Microphone is ON. Press Enter to stop (limit ${config.voice.maxRecordSeconds}s), Ctrl+C to discard.`);
  const interrupt = () => {
    recording.cancel();
    print("Discarded.");
    process.exit(130);
  };
  process.once("SIGINT", interrupt);
  await new Promise<void>((resolve) => process.stdin.once("data", () => resolve()));
  process.stdin.pause();
  let file = "";
  try {
    file = await recording.stop();
    print("Microphone is off. Transcribing…");
    const heard = await stt.transcribe(file);
    if (!heard) return print("I didn't catch any words.");
    print(`You said: ${heard}`);
    if (await runningStatus()) print((await api("POST", "/messages", { text: heard, channel: "voice", wait: true })).reply);
    else print("The daemon is not running, so nothing was sent.");
  } finally {
    process.off("SIGINT", interrupt);
    if (file) discard(file);
  }
}

async function main(): Promise<void> {
  const { words, flags } = parse(process.argv.slice(2));
  const [command = "tui", sub, third, ...rest] = words;
  const flag = (name: string) => flags[name]?.[0];

  switch (command) {
    case "help": case "-h": return print(HELP);
    case "tui": {
      if (flag("help")) return print(HELP);
      const config = loadConfig();
      print(await startDaemonProcess());
      return (await import("./tui/app.ts")).runTui(config);
    }
    case "daemon":
      if (sub === "start") return print(await startDaemonProcess());
      if (sub === "stop") return print(await stopDaemonProcess());
      if (sub === "restart") {
        print(await stopDaemonProcess());
        return print(await startDaemonProcess());
      }
      if (sub === "run") return void (await import("./daemon/main.ts"));
      if (sub === "status" || !sub) {
        const status = await runningStatus();
        return print(status ? formatStatus(status) : "Daemon is not running.");
      }
      throw new Error("Usage: marlow daemon start|stop|restart|status|run");
    case "status": {
      const status = await runningStatus();
      if (status) return print(flag("json") ? JSON.stringify(status, null, 2) : formatStatus(status));
      const config = loadConfig();
      print(`Daemon is not running. Configured mode: ${config.simulation ? "simulation" : "live"}.`);
      for (const warning of configWarnings(config)) print(`! ${warning}`);
      return;
    }
    case "chat": {
      const message = need(words.slice(1).join(" "), 'marlow chat "message"');
      return print((await api("POST", "/messages", { text: message, wait: true })).reply);
    }
    case "approvals": return print(formatApprovals(await api("GET", "/approvals")));
    case "approve": case "reject": {
      const result = await api("POST", `/approvals/${enc(need(sub, `marlow ${command} <id>`))}`, { decision: command });
      print(result.message);
      if (!result.ok) process.exitCode = 1;
      return;
    }
    case "jobs":
      if (!sub || sub === "list") return print(formatJobs(await api("GET", "/jobs")));
      if (sub === "show") return print(formatJob(await api("GET", `/jobs/${enc(need(third, "marlow jobs show <id>"))}`)));
      if (sub === "create") {
        const objective = need([third, ...rest].filter(Boolean).join(" "), 'marlow jobs create "objective"');
        const files = (flags.file ?? []).map((f) => path.resolve(f));
        const job = await api("POST", "/jobs", { objective, files, deliverable: flag("deliverable") });
        return print(`Job ${job.id} queued${job.simulated ? " (simulated worker)" : ""}.`);
      }
      if (sub === "cancel" || sub === "resume") return print((await api("POST", `/jobs/${enc(need(third, `marlow jobs ${sub} <id>`))}/${sub}`, {})).message);
      throw new Error("Usage: marlow jobs list|show|create|cancel|resume");
    case "pause": case "resume":
      await api("POST", "/control", { action: command });
      return print(command === "pause" ? "Paused: no new jobs or proactive messages." : "Resumed.");
    case "quiet":
      if (sub !== "on" && sub !== "off") throw new Error("Usage: marlow quiet on|off");
      await api("POST", "/control", { action: sub === "on" ? "quiet" : "unquiet" });
      return print(`Quiet mode ${sub}.`);
    case "notifications": return print(JSON.stringify(await api("GET", "/notifications"), null, 2));
    case "schedules": {
      if (!sub || sub === "list") return print(formatSchedules(await api("GET", "/schedules")));
      if (sub === "remove") return print((await api("DELETE", `/schedules/${enc(need(third, "marlow schedules remove <id>"))}`)).message);
      if (sub === "add") {
        const channel = flag("channel") ?? "terminal";
        let body: Record<string, unknown>;
        if (third === "daily-brief") body = { kind: "daily_brief", spec: need(rest[0], "marlow schedules add daily-brief HH:MM"), channel };
        else if (third === "reminder") body = { kind: "reminder", spec: need(rest[0], 'marlow schedules add reminder <date-time> "text"'), params: { text: need(rest.slice(1).join(" "), "reminder text") }, channel };
        else if (third === "app-check") body = { kind: "app_check", spec: need(rest[1], "marlow schedules add app-check <TOOL> <minutes>"), params: { tool: rest[0], args: JSON.parse(flag("args") ?? "{}") }, channel };
        else throw new Error("Usage: marlow schedules add daily-brief|reminder|app-check …");
        const schedule = await api("POST", "/schedules", body);
        return print(`Added ${schedule.id}.${channel !== "terminal" ? " Texts and calls still need the notification settings to allow them." : ""}`);
      }
      throw new Error("Usage: marlow schedules list|add|remove");
    }
    case "apps":
      if (!sub || sub === "list") return print(formatApps(await api("GET", "/apps")));
      if (sub === "connect" || sub === "disconnect") {
        const result = await api("POST", `/apps/${enc(need(third, `marlow apps ${sub} <toolkit>`))}/${sub}`, {});
        return print([result.note ?? result.message, result.url].filter(Boolean).join("\n"));
      }
      throw new Error("Usage: marlow apps list|connect|disconnect");
    case "conversations": {
      if (sub === "new") return print(`Created ${(await api("POST", "/conversations", { title: need([third, ...rest].filter(Boolean).join(" "), "marlow conversations new <title>") })).id}.`);
      if (sub === "switch") return print(`Now talking in ${(await api("POST", "/conversations/select", { id: need(third, "marlow conversations switch <id>") })).id}.`);
      if (sub === "delete") return print((await api("DELETE", `/conversations/${enc(need(third, "marlow conversations delete <id>"))}`)).message);
      const result = await api("GET", "/conversations");
      return print(result.conversations.map((c: any) => `${c.id === result.selected ? "*" : " "} ${c.id.padEnd(18)} ${c.title}`).join("\n"));
    }
    case "simulate": {
      if (sub === "sms") return print(Object.values(await api("POST", "/simulate/sms", { text: need([third, ...rest].filter(Boolean).join(" "), 'marlow simulate sms "text"'), from: flag("from"), id: flag("id") })).join("\n"));
      if (sub === "call") return print(Object.values(await api("POST", "/simulate/call", { text: need([third, ...rest].filter(Boolean).join(" "), 'marlow simulate call "text"'), id: flag("id") })).join("\n"));
      if (sub === "event") return print((await api("POST", "/simulate/event", { toolkit: third, text: need(rest.join(" "), 'marlow simulate event <toolkit> "summary"') })).message);
      throw new Error("Usage: marlow simulate sms|call|event");
    }
    case "activity": return print(formatActivity(await api("GET", "/activity")));
    case "export": {
      const file = path.resolve(sub ?? `export-${new Date().toISOString().slice(0, 10)}.json`);
      // The file holds private conversation text, so an existing file is never overwritten.
      fs.writeFileSync(file, JSON.stringify(await api("GET", "/export"), null, 2), { flag: "wx", mode: 0o600 });
      return print(`Exported to ${file}. It contains your conversations; store it safely.`);
    }
    case "delete-data":
      if (!flag("yes")) throw new Error("This permanently deletes stored conversations, jobs and approvals. Run: marlow delete-data --yes");
      return print((await api("POST", "/delete-data", { confirm: "DELETE" })).message);
    case "config": {
      if (sub === "path") return print(`${paths.config()}\n${paths.env()}`);
      if (sub === "check") {
        const config = loadConfig();
        const warnings = configWarnings(config);
        return print(warnings.length ? warnings.map((w) => `! ${w}`).join("\n") : "Configuration is valid.");
      }
      if (sub === "init") {
        ensureDirs();
        const made: string[] = [];
        if (!fs.existsSync(paths.config())) {
          fs.writeFileSync(paths.config(), `${JSON.stringify(defaultConfig(), null, 2)}\n`, { mode: 0o600 });
          made.push(paths.config());
        }
        if (!fs.existsSync(paths.env())) {
          fs.copyFileSync(path.join(APP_ROOT, ".env.example"), paths.env());
          made.push(paths.env());
        }
        return print(made.length ? `Created:\n${made.join("\n")}` : "Both files already exist; nothing was changed.");
      }
      throw new Error("Usage: marlow config init|path|check");
    }
    case "say": {
      const config = loadConfig();
      return createTts(config).speak(speakable(need(words.slice(1).join(" "), 'marlow say "text"'), config), config.voice);
    }
    case "listen": return listen();
    case "transcribe": {
      const config = loadConfig();
      return print(await createStt(config).transcribe(path.resolve(need(sub, "marlow transcribe <file.wav>"))));
    }
    default:
      throw new Error(`Unknown command: ${command}. Run: marlow help`);
  }
}

main().catch((error) => {
  console.error(errorText(error));
  process.exitCode = 1;
});
