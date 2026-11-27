// Builds the providers and services from configuration. Missing credentials never stop startup.
import type { Config } from "../config.ts";
import { secret } from "../config.ts";
import { ApprovalService } from "../policy/approvals.ts";
import { Dispatcher, OwnerNotificationPolicy } from "../policy/notifications.ts";
import { ComposioProvider } from "../providers/apps/composio.ts";
import { SimulatedApps } from "../providers/apps/simulated.ts";
import { AnthropicProvider } from "../providers/llm/anthropic.ts";
import { SimulatedLLM } from "../providers/llm/simulated.ts";
import { createPhone } from "../providers/phone/index.ts";
import { createStt, createTts } from "../providers/speech/index.ts";
import type { Store } from "../storage/store.ts";
import type { ConnectedAppsProvider, DaemonSignal, LLMProvider, ProviderStatus, TelephonyProvider } from "../types.ts";

export class Bus {
  private listeners = new Set<(signal: DaemonSignal) => void>();
  on(listener: (signal: DaemonSignal) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }
  emit(signal: DaemonSignal): void {
    for (const listener of this.listeners) listener(signal);
  }
}

class UnconfiguredLLM implements LLMProvider {
  readonly name = "none";
  status(): ProviderStatus {
    return { mode: "off", ready: false, detail: "Not configured: set ANTHROPIC_API_KEY, or set llm.provider to auto." };
  }
  async respond(): Promise<never> {
    throw new Error("Claude is not configured.");
  }
}

class UnconfiguredApps implements ConnectedAppsProvider {
  readonly name = "none";
  status(): ProviderStatus {
    return { mode: "off", ready: false, detail: "Not configured: set COMPOSIO_API_KEY." };
  }
  async connections() {
    return [];
  }
  async connect(): Promise<never> {
    throw new Error(this.status().detail);
  }
  async disconnect(): Promise<never> {
    throw new Error(this.status().detail);
  }
  async findTools(): Promise<never> {
    throw new Error(this.status().detail);
  }
  async getTool(): Promise<never> {
    throw new Error(this.status().detail);
  }
  async execute(): Promise<never> {
    throw new Error(this.status().detail);
  }
}

export interface Context {
  config: Config;
  store: Store;
  bus: Bus;
  llm: LLMProvider;
  apps: ConnectedAppsProvider;
  phone: TelephonyProvider;
  approvals: ApprovalService;
  dispatcher: Dispatcher;
}

function createLLM(config: Config): LLMProvider {
  const hasKey = !!secret("ANTHROPIC_API_KEY");
  if (config.llm.provider === "simulated") return new SimulatedLLM();
  if (hasKey) return new AnthropicProvider(config.llm);
  return config.llm.provider === "anthropic" ? new UnconfiguredLLM() : new SimulatedLLM();
}

function createApps(config: Config, store: Store): ConnectedAppsProvider {
  if (config.simulation) return new SimulatedApps(store, config.apps.toolkits);
  return secret("COMPOSIO_API_KEY") ? new ComposioProvider(store, config.apps.toolkits) : new UnconfiguredApps();
}

export function createContext(config: Config, store: Store): Context {
  const phone = createPhone(config);
  const policy = new OwnerNotificationPolicy(config, store);
  return {
    config,
    store,
    bus: new Bus(),
    llm: createLLM(config),
    apps: createApps(config, store),
    phone,
    approvals: new ApprovalService(store, config.approvals.expiryMinutes),
    dispatcher: new Dispatcher(config, store, policy, phone),
  };
}

export function workerStatus(config: Config): ProviderStatus {
  if (config.simulation) return { mode: "simulated", ready: true, detail: "Mock worker; no model is called and no real work is done." };
  return secret("ANTHROPIC_API_KEY")
    ? { mode: "live", ready: true, detail: `Claude Agent SDK, model ${config.jobs.model}, file tools only` }
    : { mode: "off", ready: false, detail: "Not configured: set ANTHROPIC_API_KEY." };
}

export function speechStatus(config: Config): { stt: ProviderStatus; tts: ProviderStatus } {
  return { stt: createStt(config).status(), tts: createTts(config).status() };
}
