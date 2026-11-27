// Speech-to-text, text-to-speech and push-to-talk capture. Audio files are temporary and deleted after use.
import { spawn } from "node:child_process";
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { Config } from "../../config.ts";
import { secret } from "../../config.ts";
import { ensureDirs, paths } from "../../paths.ts";
import { redactSecrets, stripControl } from "../../redact.ts";
import type { ProviderStatus, SpeechToTextProvider, TextToSpeechProvider, VoiceProfile } from "../../types.ts";

const here = path.dirname(fileURLToPath(import.meta.url));
const isWindows = process.platform === "win32";

function tempAudio(): string {
  ensureDirs();
  return path.join(paths.tmp(), `audio-${crypto.randomBytes(6).toString("hex")}.wav`);
}

export function discard(file: string): void {
  fs.rmSync(file, { force: true });
}

function powershell(script: string, args: string[]): ChildProcessWithoutNullStreams {
  // Speech scripts get the system environment only, never provider credentials.
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/(KEY|TOKEN|SECRET|SID|PASSWORD)/i.test(name)));
  return spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "RemoteSigned", "-File", path.join(here, script), ...args], { env, windowsHide: true });
}

function collect(child: ChildProcessWithoutNullStreams, signal?: AbortSignal, timeoutMs = 90_000): Promise<string> {
  return new Promise((resolve, reject) => {
    let out = "";
    let err = "";
    const timer = setTimeout(() => child.kill(), timeoutMs);
    const abort = () => child.kill();
    signal?.addEventListener("abort", abort, { once: true });
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (err += d));
    child.on("error", reject);
    child.on("close", (code) => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", abort);
      if (signal?.aborted) reject(new Error("Cancelled."));
      else if (code === 0) resolve(out.trim());
      else reject(new Error(stripControl(redactSecrets(err.split("\n")[0] ?? "")).trim() || `Speech process ended with code ${code}.`));
    });
  });
}

export class WindowsSpeech implements SpeechToTextProvider, TextToSpeechProvider {
  readonly name = "windows";
  status(): ProviderStatus {
    return isWindows
      ? { mode: "live", ready: true, detail: "Built-in Windows speech (offline, no credentials)." }
      : { mode: "off", ready: false, detail: "Built-in speech is only available on Windows." };
  }
  async transcribe(wavPath: string, signal?: AbortSignal): Promise<string> {
    return collect(powershell("windows-stt.ps1", ["-Path", path.resolve(wavPath)]), signal);
  }
  async speak(text: string, profile: VoiceProfile, signal?: AbortSignal): Promise<void> {
    const args = ["-Rate", String(Math.round(profile.rate))];
    if (profile.voiceId) args.push("-Voice", profile.voiceId);
    const child = powershell("windows-tts.ps1", args);
    child.stdin.end(text, "utf8");
    await collect(child, signal, 180_000);
  }
}

/** Any service that implements OpenAI's /audio/transcriptions and /audio/speech endpoints. */
export class OpenAISpeech implements SpeechToTextProvider, TextToSpeechProvider {
  readonly name = "openai";
  private config: Config["voice"];
  constructor(config: Config["voice"]) {
    this.config = config;
  }
  private base(): string {
    return (secret("SPEECH_BASE_URL") || "https://api.openai.com/v1").replace(/\/$/, "");
  }
  status(): ProviderStatus {
    return secret("SPEECH_API_KEY")
      ? { mode: "live", ready: true, detail: `OpenAI-compatible speech at ${new URL(this.base()).host}` }
      : { mode: "off", ready: false, detail: "Not configured: set SPEECH_API_KEY." };
  }
  private async request(endpoint: string, init: RequestInit, signal?: AbortSignal): Promise<Response> {
    const response = await fetch(`${this.base()}${endpoint}`, {
      ...init,
      headers: { Authorization: `Bearer ${secret("SPEECH_API_KEY")}`, ...(init.headers as Record<string, string> | undefined) },
      signal: AbortSignal.any([AbortSignal.timeout(60_000), ...(signal ? [signal] : [])]),
    });
    if (!response.ok) throw new Error(`Speech service returned HTTP ${response.status}.`);
    return response;
  }
  async transcribe(wavPath: string, signal?: AbortSignal): Promise<string> {
    const form = new FormData();
    form.set("model", this.config.openaiSttModel);
    form.set("file", new Blob([fs.readFileSync(wavPath)], { type: "audio/wav" }), "speech.wav");
    const response = await this.request("/audio/transcriptions", { method: "POST", body: form }, signal);
    return String(((await response.json()) as { text?: string }).text ?? "").trim();
  }
  async speak(text: string, profile: VoiceProfile, signal?: AbortSignal): Promise<void> {
    if (!isWindows) throw new Error("Playback is implemented for Windows only.");
    const speed = Math.min(2, Math.max(0.5, 1 + profile.rate / 10));
    const response = await this.request("/audio/speech", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ model: this.config.openaiTtsModel, voice: profile.voiceId || "alloy", input: text.slice(0, 4000), response_format: "wav", speed }),
    }, signal);
    const file = tempAudio();
    try {
      fs.writeFileSync(file, Buffer.from(await response.arrayBuffer()));
      const player = spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", "(New-Object System.Media.SoundPlayer $env:MARLOW_WAV).PlaySync()"], {
        env: { SystemRoot: process.env.SystemRoot, PATH: process.env.PATH, MARLOW_WAV: file },
        windowsHide: true,
      });
      await collect(player, signal, 180_000);
    } finally {
      discard(file);
    }
  }
}

export class NoSpeech implements SpeechToTextProvider, TextToSpeechProvider {
  readonly name = "off";
  private reason: string;
  constructor(reason: string) {
    this.reason = reason;
  }
  status(): ProviderStatus {
    return { mode: "off", ready: false, detail: this.reason };
  }
  async transcribe(): Promise<string> {
    throw new Error(this.reason);
  }
  async speak(): Promise<void> {
    throw new Error(this.reason);
  }
}

function choose(setting: "auto" | "windows" | "openai" | "off", config: Config["voice"]): SpeechToTextProvider & TextToSpeechProvider {
  if (setting === "off") return new NoSpeech("Turned off in configuration. Text mode still works.");
  if (setting === "openai") return new OpenAISpeech(config);
  if (setting === "windows") return new WindowsSpeech();
  if (secret("SPEECH_API_KEY")) return new OpenAISpeech(config);
  return isWindows ? new WindowsSpeech() : new NoSpeech("Not configured. Text mode still works.");
}

export const createStt = (config: Config): SpeechToTextProvider => choose(config.voice.stt, config.voice);
export const createTts = (config: Config): TextToSpeechProvider => choose(config.voice.tts, config.voice);

/** Applies persona pronunciation hints and drops markup that reads badly aloud. */
export function speakable(text: string, config: Config): string {
  let out = stripControl(text).replace(/\(simulated\)\s*/gi, "Simulated. ").replace(/https?:\/\/\S+/g, "a link").replace(/[*_`#>]/g, "");
  for (const [word, spoken] of Object.entries(config.assistant.pronunciation)) {
    out = out.replace(new RegExp(`\\b${word.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`, "gi"), spoken);
  }
  return out.slice(0, 3000);
}

export interface Recording {
  /** Stops the microphone and resolves with the audio file. The caller must discard it. */
  stop(): Promise<string>;
  cancel(): void;
}

/** The microphone is active only between this call and stop() or cancel(). */
export async function startRecording(maxSeconds: number): Promise<Recording> {
  if (!isWindows) throw new Error("Microphone capture is implemented for Windows only.");
  const file = tempAudio();
  const child = powershell("windows-record.ps1", ["-Path", file, "-MaxSeconds", String(maxSeconds)]);
  const finished = collect(child, undefined, (maxSeconds + 30) * 1000);
  finished.catch(() => {});
  await new Promise<void>((resolve, reject) => {
    const onData = (d: Buffer) => {
      if (d.toString().includes("RECORDING")) {
        child.stdout.off("data", onData);
        resolve();
      }
    };
    child.stdout.on("data", onData);
    finished.then(() => reject(new Error("Recording ended before it started."))).catch(reject);
  });
  return {
    async stop() {
      if (child.stdin.writable) child.stdin.end("\n");
      const output = await finished;
      if (!output.includes("SAVED") || !fs.existsSync(file)) throw new Error("No audio was saved.");
      return file;
    },
    cancel() {
      child.kill();
      finished.catch(() => {}).finally(() => discard(file));
    },
  };
}
