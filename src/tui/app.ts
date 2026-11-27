// Terminal UI. It only displays daemon state and sends the owner's input; closing it changes nothing in the daemon.
import { Box, render, Text, useApp, useInput, useWindowSize } from "ink";
import React, { useCallback, useEffect, useRef, useState } from "react";
import type { Config } from "../config.ts";
import { api, stream } from "../daemon/client.ts";
import { createStt, createTts, discard, speakable, startRecording } from "../providers/speech/index.ts";
import type { Recording } from "../providers/speech/index.ts";
import { errorText, stripControl } from "../redact.ts";
import type { Approval, DaemonSignal, Job, Message } from "../types.ts";
import { formatActivity, formatApprovals, formatApps, formatJob, formatJobs, formatStatus, UI_HELP } from "./format.ts";

const h = React.createElement;
const VIEWS = ["chat", "approvals", "jobs", "events", "status", "help"] as const;
type View = (typeof VIEWS)[number];
type Activity = "idle" | "recording" | "transcribing" | "speaking";

interface Line {
  text: string;
  color?: string;
  bold?: boolean;
}

export function wrap(text: string, width: number): string[] {
  return stripControl(text).split("\n").flatMap((raw) => {
    const out: string[] = [];
    let rest = raw;
    while (rest.length > width) {
      let cut = rest.lastIndexOf(" ", width);
      if (cut < width / 2) cut = width;
      out.push(rest.slice(0, cut));
      rest = rest.slice(cut).trimStart();
    }
    out.push(rest);
    return out;
  });
}

const CHANNEL_COLOR: Record<string, string> = { terminal: "cyan", voice: "magenta", sms: "yellow", call: "yellow", job: "green", schedule: "blue", system: "gray", app: "blue" };

function chatLines(messages: Message[], name: string, width: number): Line[] {
  return messages.flatMap((m) => {
    const who = m.role === "user" ? "You" : m.role === "assistant" ? name : "Notice";
    const header = `[${m.channel}] ${who} · ${new Date(m.createdAt).toLocaleTimeString()}${m.simulated ? " · simulated" : ""}`;
    return [{ text: header, color: CHANNEL_COLOR[m.channel] ?? "white", bold: true }, ...wrap(m.text, width).map((text) => ({ text: `  ${text}` })), { text: "" }];
  });
}

export function App({ config }: { config: Config }): React.ReactElement {
  const { exit } = useApp();
  const { columns, rows } = useWindowSize();
  const [view, setView] = useState<View>("chat");
  const [status, setStatus] = useState<any>(null);
  const [online, setOnline] = useState(false);
  const [messages, setMessages] = useState<Message[]>([]);
  const [approvals, setApprovals] = useState<Approval[]>([]);
  const [jobs, setJobs] = useState<Job[]>([]);
  const [panel, setPanel] = useState("");
  const [input, setInput] = useState("");
  const [fromVoice, setFromVoice] = useState(false);
  const [partial, setPartial] = useState("");
  const [thinking, setThinking] = useState(false);
  const [activity, setActivity] = useState<Activity>("idle");
  const [notice, setNotice] = useState<{ text: string; level: string }>({ text: "Type a message, or /help.", level: "info" });
  const [scroll, setScroll] = useState(0);
  const [speakReplies, setSpeakReplies] = useState(config.voice.speakReplies);

  const selected = useRef("main");
  const speakRef = useRef(speakReplies);
  speakRef.current = speakReplies;
  const recording = useRef<Recording | null>(null);
  const speech = useRef<AbortController | null>(null);

  const fail = useCallback((error: unknown) => setNotice({ text: errorText(error), level: "error" }), []);

  const refresh = useCallback(async () => {
    const next = await api("GET", "/status");
    selected.current = next.selectedConversation;
    setStatus(next);
    setMessages(await api("GET", `/messages?conversation=${next.selectedConversation}&limit=100`));
    setApprovals(await api("GET", "/approvals"));
    setJobs(await api("GET", "/jobs"));
  }, []);

  const say = useCallback(async (text: string) => {
    speech.current?.abort();
    const controller = new AbortController();
    speech.current = controller;
    setActivity("speaking");
    try {
      await createTts(config).speak(speakable(text, config), config.voice, controller.signal);
    } catch (error) {
      if (!controller.signal.aborted) fail(`Speech failed: ${errorText(error)}. Replies stay on screen.`);
    } finally {
      if (speech.current === controller) setActivity("idle");
    }
  }, [config, fail]);

  useEffect(() => {
    const abort = new AbortController();
    const onSignal = (signal: DaemonSignal) => {
      if (signal.type === "delta") {
        if (signal.conversationId === selected.current) setPartial((p) => p + signal.text);
      } else if (signal.type === "thinking") {
        if (signal.conversationId === selected.current) {
          setThinking(signal.active);
          if (signal.active) setPartial("");
        }
      } else if (signal.type === "message") {
        const m = signal.message;
        if (m.conversationId !== selected.current) {
          if (m.role !== "user") setNotice({ text: `New in "${m.conversationId}": ${stripControl(m.text).slice(0, 120)}  (/switch ${m.conversationId})`, level: "info" });
          return;
        }
        setMessages((all) => (all.some((x) => x.id === m.id) ? all : [...all, m].slice(-200)));
        setScroll(0);
        if (m.role === "assistant") {
          setPartial("");
          if (speakRef.current && (m.channel === "voice" || m.channel === "terminal")) void say(m.text);
        }
      } else if (signal.type === "notice") setNotice({ text: signal.text, level: signal.level });
      else refresh().catch(fail);
    };
    void (async () => {
      while (!abort.signal.aborted) {
        try {
          await refresh();
          setOnline(true);
          await stream(onSignal, abort.signal);
        } catch (error) {
          if (!abort.signal.aborted) fail(error);
        }
        if (abort.signal.aborted) return;
        setOnline(false);
        await new Promise((resolve) => setTimeout(resolve, 1500));
      }
    })();
    return () => {
      abort.abort();
      recording.current?.cancel();
      speech.current?.abort();
    };
  }, [refresh, fail, say]);

  const show = useCallback(async (next: View) => {
    setView(next);
    setScroll(0);
    if (next === "events") setPanel(formatActivity(await api("GET", "/activity")));
    if (next === "status") {
      const [s, apps, notifications] = await Promise.all([api("GET", "/status"), api("GET", "/apps"), api("GET", "/notifications")]);
      setPanel(`${formatStatus(s)}\n\n${formatApps(apps)}\n\nNotifications\n${JSON.stringify(notifications, null, 2)}`);
    }
    if (next === "help") setPanel(UI_HELP);
    if (next === "approvals" || next === "jobs") {
      setPanel("");
      await refresh();
    }
  }, [refresh]);

  const command = useCallback(async (line: string) => {
    const [name = "", ...args] = line.slice(1).trim().split(/\s+/);
    const rest = args.join(" ");
    const done = (text: string) => setNotice({ text, level: "info" });
    const need = (usage: string) => {
      if (!rest) throw new Error(`Usage: ${usage}`);
      return rest;
    };
    switch (name.toLowerCase()) {
      case "help": case "approvals": case "jobs": case "events": case "status": case "chat":
        return show(name.toLowerCase() as View);
      case "approve": case "reject": {
        const result = await api("POST", `/approvals/${encodeURIComponent(need(`/${name} <id>`))}`, { decision: name.toLowerCase() });
        setNotice({ text: result.message, level: result.ok ? "info" : "error" });
        return refresh();
      }
      case "job": {
        const detail = await api("GET", `/jobs/${encodeURIComponent(need("/job <id>"))}`);
        setView("jobs");
        return setPanel(formatJob(detail));
      }
      case "delegate": {
        const job = await api("POST", "/jobs", { objective: need("/delegate <objective>") });
        return done(`Job ${job.id} queued.`);
      }
      case "cancel": return done((await api("POST", `/jobs/${encodeURIComponent(need("/cancel <job id>"))}/cancel`, {})).message);
      case "pause": await api("POST", "/control", { action: "pause" }); return done("Paused.");
      case "resume":
        if (rest) return done((await api("POST", `/jobs/${encodeURIComponent(rest)}/resume`, {})).message);
        await api("POST", "/control", { action: "resume" });
        return done("Resumed.");
      case "quiet":
        if (rest !== "on" && rest !== "off") throw new Error("Usage: /quiet on|off");
        await api("POST", "/control", { action: rest === "on" ? "quiet" : "unquiet" });
        return done(`Quiet mode ${rest}.`);
      case "new": await api("POST", "/conversations", { title: need("/new <title>") }); setView("chat"); return refresh();
      case "switch": await api("POST", "/conversations/select", { id: need("/switch <conversation id>") }); setView("chat"); setPartial(""); return refresh();
      case "conversations": {
        const result = await api("GET", "/conversations");
        setView("status");
        return setPanel(result.conversations.map((c: any) => `${c.id === result.selected ? "*" : " "} ${c.id}  ${c.title}`).join("\n"));
      }
      case "apps": setView("status"); return setPanel(formatApps(await api("GET", "/apps")));
      case "connect": {
        const result = await api("POST", `/apps/${encodeURIComponent(need("/connect <toolkit>"))}/connect`, {});
        setView("status");
        return setPanel(`${result.note}${result.url ? `\n\n${result.url}` : ""}`);
      }
      case "disconnect": return done((await api("POST", `/apps/${encodeURIComponent(need("/disconnect <toolkit>"))}/disconnect`, {})).message);
      case "sms": return done((await api("POST", "/simulate/sms", { text: need("/sms <text>") })).message);
      case "call": return done((await api("POST", "/simulate/call", { text: need("/call <text>") })).message);
      case "voice":
        if (rest !== "on" && rest !== "off") throw new Error("Usage: /voice on|off");
        setSpeakReplies(rest === "on");
        if (rest === "off") speech.current?.abort();
        return done(`Spoken replies ${rest}.`);
      case "say": return void say(need("/say <text>"));
      case "stop": speech.current?.abort(); await api("POST", "/cancel", {}); return done("Stopped.");
      case "quit": case "exit": return exit();
      default: throw new Error(`Unknown command /${name}. Try /help.`);
    }
  }, [exit, refresh, say, show]);

  const toggleRecording = useCallback(async () => {
    if (activity === "transcribing") return;
    if (recording.current) {
      const current = recording.current;
      recording.current = null;
      setActivity("transcribing");
      let file = "";
      try {
        file = await current.stop();
        const heard = await createStt(config).transcribe(file);
        if (heard) {
          setInput((existing) => (existing ? `${existing} ${heard}` : heard));
          setFromVoice(true);
          setNotice({ text: "Check the transcript, then press Enter to send it.", level: "info" });
        } else setNotice({ text: "I didn't catch any words. Press Ctrl+R to try again.", level: "warn" });
      } catch (error) {
        fail(`Transcription failed: ${errorText(error)}. You can type instead.`);
      } finally {
        if (file) discard(file); // raw audio is never kept
        setActivity("idle");
      }
      return;
    }
    speech.current?.abort();
    const stt = createStt(config).status();
    if (!stt.ready) return setNotice({ text: `Voice input unavailable. ${stt.detail}`, level: "warn" });
    try {
      setActivity("recording");
      recording.current = await startRecording(config.voice.maxRecordSeconds);
      setNotice({ text: `Microphone is ON. Ctrl+R to finish, Esc to discard (limit ${config.voice.maxRecordSeconds}s).`, level: "warn" });
    } catch (error) {
      recording.current = null;
      setActivity("idle");
      fail(error);
    }
  }, [activity, config, fail]);

  useInput((typed, key) => {
    if (key.ctrl && typed === "r") return void toggleRecording();
    if (key.ctrl && typed === "t") return setSpeakReplies((v) => !v);
    if (key.escape) {
      if (recording.current) {
        recording.current.cancel();
        recording.current = null;
        setActivity("idle");
        return setNotice({ text: "Recording discarded.", level: "info" });
      }
      if (activity === "speaking") return speech.current?.abort();
      if (input) {
        setFromVoice(false);
        return setInput("");
      }
      return exit();
    }
    if (key.tab) {
      const index = VIEWS.indexOf(view);
      return void show(VIEWS[(index + (key.shift ? VIEWS.length - 1 : 1)) % VIEWS.length]!).catch(fail);
    }
    if (key.upArrow) return setScroll((s) => s + 1);
    if (key.downArrow) return setScroll((s) => Math.max(0, s - 1));
    if (key.pageUp) return setScroll((s) => s + 10);
    if (key.pageDown) return setScroll((s) => Math.max(0, s - 10));
    if (key.return) {
      const line = input.trim();
      if (!line) return;
      setInput("");
      setScroll(0);
      const channel = fromVoice ? "voice" : "terminal";
      setFromVoice(false);
      if (line.startsWith("/")) return void command(line).catch(fail);
      setView("chat");
      return void api("POST", "/messages", { text: line, channel }).catch(fail);
    }
    if (key.backspace || key.delete) return setInput((v) => v.slice(0, -1));
    if (!key.ctrl && !key.meta && typed) setInput((v) => (v + stripControl(typed.replace(/[\r\n\t]+/g, " "))).slice(0, 4000));
  });

  const width = Math.max(30, (columns || 80) - 2);
  const height = Math.max(5, (rows || 24) - 10);
  const name = status?.name ?? config.assistant.name;

  let lines: Line[];
  if (view === "chat") {
    lines = chatLines(messages, name, width - 2);
    if (partial) lines.push({ text: `${name} (writing)`, bold: true }, ...wrap(partial, width - 2).map((text) => ({ text: `  ${text}` })));
    if (!lines.length) lines = [{ text: "No messages yet. Say hello, or type /help.", color: "gray" }];
  } else {
    const body = view === "approvals" ? formatApprovals(approvals) : view === "jobs" ? panel || formatJobs(jobs) : panel || "Loading…";
    lines = wrap(body, width).map((text) => ({ text }));
  }
  // The chat sticks to the newest line; other views start at the top.
  const maxScroll = Math.max(0, lines.length - height);
  const offset = Math.min(scroll, maxScroll);
  const start = view === "chat" ? maxScroll - offset : offset;
  const visible = lines.slice(start, start + height);

  const short = (p: any) => (!p ? "?" : p.mode === "live" && p.ready ? "live" : p.mode === "simulated" ? "simulated" : "not configured");
  const providers = status?.providers;
  const state = activity !== "idle" ? activity : thinking ? "thinking" : notice.level === "error" ? "error" : "idle";
  const stateLabel = activity === "recording" ? "● RECORDING (mic on)" : state;

  return h(Box, { flexDirection: "column", width: columns || 80 },
    h(Text, { wrap: "truncate" },
      h(Text, { bold: true }, `${name} `),
      h(Text, { color: status?.simulation === false ? "red" : "yellow", bold: true }, status?.simulation === false ? "LIVE" : "SIMULATION"),
      `  daemon: ${online ? "up" : "DOWN"}  jobs: ${status ? `${status.jobs.running} running, ${status.jobs.queued} queued` : "?"}  approvals: ${status?.pendingApprovals ?? "?"}`,
      status?.paused ? h(Text, { color: "red", bold: true }, "  PAUSED") : null,
      status?.quiet ? h(Text, { color: "blue", bold: true }, "  QUIET") : null,
    ),
    h(Text, { color: "gray", wrap: "truncate" },
      `model: ${short(providers?.llm)} · apps (Composio): ${short(providers?.apps)} · phone: ${short(providers?.phone)} · listen: ${short(providers?.stt)} · speak: ${short(providers?.tts)}${speakReplies ? " (on)" : ""} · talking to: ${selected.current}`),
    h(Text, { wrap: "truncate" }, ...VIEWS.map((v) => h(Text, { key: v, inverse: v === view }, ` ${v}${v === "approvals" && status?.pendingApprovals ? ` (${status.pendingApprovals})` : ""} `))),
    h(Box, { flexDirection: "column", height, borderStyle: "single", borderLeft: false, borderRight: false, borderBottom: false, borderTop: false },
      ...visible.map((line, i) => h(Text, { key: i, color: line.color, bold: line.bold, wrap: "truncate" }, line.text || " "))),
    h(Text, { color: "gray" }, "─".repeat(width)),
    h(Text, { color: notice.level === "error" ? "red" : notice.level === "warn" ? "yellow" : "gray", wrap: "truncate-end" }, stripControl(notice.text).replace(/\n/g, " ")),
    h(Text, { color: activity === "recording" ? "red" : "green", bold: activity === "recording" }, `state: ${stateLabel}`),
    h(Text, { wrap: "truncate-start" }, h(Text, { bold: true }, fromVoice ? "voice> " : "> "), input, h(Text, { inverse: true }, " ")),
    h(Text, { color: "gray", wrap: "truncate" }, "Enter send · Tab views · ↑↓ scroll · Ctrl+R talk · Ctrl+T spoken replies · Esc leave (daemon keeps running)"),
  );
}

export async function runTui(config: Config): Promise<void> {
  if (!process.stdin.isTTY) throw new Error("The terminal UI needs an interactive terminal. Use commands such as `marlow chat` instead.");
  const instance = render(h(App, { config }));
  await instance.waitUntilExit();
  console.log("Left the terminal UI. The daemon and its jobs keep running. Stop it with: marlow daemon stop");
}
