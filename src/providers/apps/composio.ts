// Composio adapter: one session for the single owner, restricted to the allowlisted toolkits.
// Connection secrets stay with Composio; only metadata is returned from here.
import { Composio } from "@composio/core";
import { secret } from "../../config.ts";
import type { Store } from "../../storage/store.ts";
import type { AppConnection, AppTool, ConnectedAppsProvider, ProviderStatus } from "../../types.ts";
import { log } from "../../logger.ts";
import { errorText } from "../../redact.ts";

type Session = Awaited<ReturnType<Composio["create"]>>;

export class ComposioProvider implements ConnectedAppsProvider {
  readonly name = "composio";
  private composio: Composio;
  private store: Store;
  private toolkits: string[];
  private session: Session | null = null;

  constructor(store: Store, toolkits: string[]) {
    this.store = store;
    this.toolkits = toolkits;
    this.composio = new Composio({ apiKey: secret("COMPOSIO_API_KEY"), allowTracking: false });
  }

  status(): ProviderStatus {
    return this.toolkits.length
      ? { mode: "live", ready: true, detail: `Composio, toolkits: ${this.toolkits.join(", ")}` }
      : { mode: "off", ready: false, detail: "No toolkits allowed (apps.toolkits is empty)." };
  }

  private async getSession(): Promise<Session> {
    if (this.session) return this.session;
    if (!this.toolkits.length) throw new Error("No toolkits are allowed. Add some to apps.toolkits.");
    // The stored session is reused only while the allowlist is unchanged.
    const scope = [...this.toolkits].sort().join(",");
    const saved = this.store.getMeta("composio_session");
    if (saved) {
      const { id, scope: savedScope } = JSON.parse(saved) as { id: string; scope: string };
      if (savedScope === scope) {
        try {
          this.session = await this.composio.use(id);
          return this.session;
        } catch (error) {
          log("warn", "stored Composio session could not be reused", { error: errorText(error) });
        }
      }
    }
    this.session = await this.composio.create(this.store.userId(), { toolkits: this.toolkits, manageConnections: false });
    this.store.setMeta("composio_session", JSON.stringify({ id: this.session.sessionId, scope }));
    return this.session;
  }

  private allowed(toolkit: string): string {
    const slug = toolkit.toLowerCase();
    if (!this.toolkits.includes(slug)) throw new Error(`Toolkit "${slug}" is not allowed. Add it to apps.toolkits first.`);
    return slug;
  }

  async connections(): Promise<AppConnection[]> {
    try {
      const session = await this.getSession();
      const result = await session.toolkits({ toolkits: this.toolkits, limit: 50 });
      return this.toolkits.map((toolkit) => {
        const item = result.items.find((entry) => entry.slug.toLowerCase() === toolkit);
        if (!item) return { toolkit, state: "unavailable" as const };
        if (item.isNoAuth || item.connection?.isActive) return { toolkit, state: "connected" as const };
        const expired = item.connection?.connectedAccount?.status === "EXPIRED";
        return { toolkit, state: expired ? ("expired" as const) : ("disconnected" as const) };
      });
    } catch (error) {
      log("warn", "Composio status failed", { error: errorText(error) });
      return this.toolkits.map((toolkit) => ({ toolkit, state: "unavailable" as const }));
    }
  }

  async connect(toolkit: string): Promise<{ url: string | null; note: string }> {
    const slug = this.allowed(toolkit);
    const request = await (await this.getSession()).authorize(slug);
    return request.redirectUrl
      ? { url: request.redirectUrl, note: `Open this Composio Connect Link to authorise ${slug}, then check apps list.` }
      : { url: null, note: `Composio returned no link for ${slug}; check its status with apps list.` };
  }

  async disconnect(toolkit: string): Promise<string> {
    const slug = this.allowed(toolkit);
    const session = await this.getSession();
    const result = await session.toolkits({ toolkits: [slug] });
    const accountId = result.items[0]?.connection?.connectedAccount?.id;
    if (!accountId) return `${slug} has no connected account.`;
    await this.composio.connectedAccounts.delete(accountId);
    this.session = null;
    return `Disconnected ${slug}.`;
  }

  async findTools(query: string, toolkit?: string): Promise<AppTool[]> {
    const session = await this.getSession();
    const scope = toolkit ? [this.allowed(toolkit)] : this.toolkits;
    const found = await session.search({ query, toolkits: scope });
    const slugs = [...new Set(found.results.flatMap((r) => r.primaryToolSlugs))].slice(0, 5);
    const tools = await Promise.all(slugs.map((slug) => this.getTool(slug).catch(() => null)));
    return tools.filter((t): t is AppTool => t !== null);
  }

  async getTool(slug: string): Promise<AppTool | null> {
    const tool = await this.composio.tools.getRawComposioToolBySlug(slug);
    const toolkit = tool.toolkit?.slug?.toLowerCase() ?? "";
    if (!this.toolkits.includes(toolkit)) return null;
    return { slug: tool.slug, toolkit, description: (tool.description ?? "").slice(0, 400), tags: tool.tags ?? [], inputSchema: tool.inputParameters ?? {} };
  }

  async execute(slug: string, args: Record<string, unknown>): Promise<{ ok: boolean; data: unknown; error: string }> {
    const result = await (await this.getSession()).execute(slug, args);
    return { ok: result.resultType === "completed", data: result.data, error: result.error ?? (result.resultType === "completed" ? "" : result.resultType) };
  }
}
