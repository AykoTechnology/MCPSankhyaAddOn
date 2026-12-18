import { type Dispatcher, request } from "undici";
import { z } from "zod";

export interface DirectoryUser {
  /** Entra object id (stable; never the UPN, which can change). */
  oid: string;
  upn: string;
  displayName: string | undefined;
  /** `accountEnabled` in Entra. */
  enabled: boolean;
  /** Which of the configured groups the user belongs to (transitively). */
  groups: string[];
}

/** Source of truth for who may use the MCP. Read-only. */
export interface DirectoryProvider {
  /** Every member of the configured groups, merged by user. Throws if any group cannot be read. */
  fetchMembers(groupIds: readonly string[]): Promise<DirectoryUser[]>;
}

export const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export class DirectoryError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DirectoryError";
  }
}

const GRAPH_HOST = "graph.microsoft.com";

const tokenSchema = z.object({ access_token: z.string().min(1), expires_in: z.number() });
const pageSchema = z.object({
  value: z.array(
    z.object({
      id: z.string(),
      userPrincipalName: z.string().nullish(),
      displayName: z.string().nullish(),
      accountEnabled: z.boolean().nullish(),
    }),
  ),
  "@odata.nextLink": z.string().optional(),
});

export interface GraphOptions {
  tenantId: string;
  clientId: string;
  clientSecret: string;
  dispatcher: Dispatcher;
  /** Overridable for sovereign clouds / tests. */
  loginBase?: string;
  graphBase?: string;
  timeoutMs?: number;
  now?: () => number;
}

/**
 * Microsoft Graph with the client-credentials flow. Needs an app registration with the
 * application permissions `GroupMember.Read.All` and `User.Read.All` (admin consent), nothing more.
 * The secret is never logged; errors carry only status codes.
 */
export class GraphDirectory implements DirectoryProvider {
  private token: { value: string; until: number } | undefined;
  private readonly loginBase: string;
  private readonly graphBase: string;
  private readonly timeoutMs: number;
  private readonly now: () => number;

  constructor(private readonly options: GraphOptions) {
    this.loginBase = options.loginBase ?? "https://login.microsoftonline.com";
    this.graphBase = options.graphBase ?? `https://${GRAPH_HOST}`;
    this.timeoutMs = options.timeoutMs ?? 15_000;
    this.now = options.now ?? Date.now;
  }

  async fetchMembers(groupIds: readonly string[]): Promise<DirectoryUser[]> {
    const users = new Map<string, DirectoryUser>();
    for (const groupId of groupIds) {
      if (!GUID.test(groupId)) throw new DirectoryError("Invalid group id.");
      let url: URL | undefined = new URL(
        `${this.graphBase}/v1.0/groups/${groupId}/transitiveMembers/microsoft.graph.user`,
      );
      url.searchParams.set("$select", "id,userPrincipalName,displayName,accountEnabled");
      url.searchParams.set("$top", "999");

      for (let pages = 0; url; pages++) {
        if (pages > 200) throw new DirectoryError("Too many pages from Graph.");
        const page = pageSchema.safeParse(await this.get(url));
        if (!page.success) throw new DirectoryError("Unexpected Graph response.");
        for (const m of page.data.value) {
          if (!GUID.test(m.id) || !m.userPrincipalName) continue;
          const user = users.get(m.id) ?? {
            oid: m.id.toLowerCase(),
            upn: m.userPrincipalName.toLowerCase(),
            displayName: m.displayName ?? undefined,
            enabled: m.accountEnabled !== false,
            groups: [],
          };
          if (!user.groups.includes(groupId.toLowerCase())) user.groups.push(groupId.toLowerCase());
          users.set(m.id, user);
        }
        url = this.nextPage(page.data["@odata.nextLink"]);
      }
    }
    return [...users.values()];
  }

  /** The next link must stay on the Graph host: a tampered link must not receive our token. */
  private nextPage(link: string | undefined): URL | undefined {
    if (!link) return undefined;
    const next = new URL(link);
    const expected = new URL(this.graphBase);
    if (next.protocol !== expected.protocol || next.host !== expected.host) {
      throw new DirectoryError("Graph returned a next link on an unexpected host.");
    }
    return next;
  }

  private async accessToken(): Promise<string> {
    if (this.token && this.token.until > this.now()) return this.token.value;
    const { tenantId, clientId, clientSecret, dispatcher } = this.options;
    const body = new URLSearchParams({
      grant_type: "client_credentials",
      client_id: clientId,
      client_secret: clientSecret,
      scope: "https://graph.microsoft.com/.default",
    }).toString();
    let res;
    try {
      res = await request(`${this.loginBase}/${tenantId}/oauth2/v2.0/token`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body,
        dispatcher,
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch {
      throw new DirectoryError("Could not reach the Entra token endpoint.");
    }
    const text = await res.body.text();
    if (res.statusCode !== 200) {
      throw new DirectoryError(`Entra token request failed (HTTP ${String(res.statusCode)}).`);
    }
    const parsed = tokenSchema.safeParse(safeJson(text));
    if (!parsed.success) throw new DirectoryError("Unexpected Entra token response.");
    this.token = {
      value: parsed.data.access_token,
      until: this.now() + Math.max(0, parsed.data.expires_in - 60) * 1000,
    };
    return this.token.value;
  }

  private async get(url: URL, attempt = 0): Promise<unknown> {
    const token = await this.accessToken();
    let res;
    try {
      res = await request(url, {
        method: "GET",
        headers: { authorization: `Bearer ${token}`, accept: "application/json" },
        dispatcher: this.options.dispatcher,
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch {
      throw new DirectoryError("Could not reach Microsoft Graph.");
    }
    const text = await res.body.text();
    if ((res.statusCode === 429 || res.statusCode >= 500) && attempt < 2) {
      const wait = Math.min(10, Number(res.headers["retry-after"]) || 1);
      await new Promise((r) => setTimeout(r, wait * 1000));
      return this.get(url, attempt + 1);
    }
    if (res.statusCode === 401) this.token = undefined;
    if (res.statusCode !== 200) {
      throw new DirectoryError(`Microsoft Graph request failed (HTTP ${String(res.statusCode)}).`);
    }
    return safeJson(text);
  }
}

function safeJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/** Fixed in-memory directory: tests and local development without an Entra tenant. */
export class StaticDirectory implements DirectoryProvider {
  constructor(private readonly users: DirectoryUser[]) {}
  fetchMembers(groupIds: readonly string[]): Promise<DirectoryUser[]> {
    const wanted = new Set(groupIds.map((g) => g.toLowerCase()));
    return Promise.resolve(
      this.users
        .map((u) => ({ ...u, groups: u.groups.filter((g) => wanted.has(g.toLowerCase())) }))
        .filter((u) => u.groups.length > 0),
    );
  }
}
