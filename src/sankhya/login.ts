import type { Dispatcher } from "undici";
import type { AppConfig } from "../config/env.js";
import { extractSessionId } from "./envelope.js";
import { postJson } from "./http.js";
import type { Authenticator } from "./session-manager.js";

/** MobileLoginSP.login / logout on the native Sankhya context (/mge/service.sbr). */
export class SankhyaAuthenticator implements Authenticator {
  constructor(
    private readonly config: AppConfig,
    private readonly dispatcher: Dispatcher,
  ) {}

  private url(serviceName: string, session?: string): URL {
    const url = new URL(this.config.sankhya.loginPath, this.config.sankhya.baseUrl);
    url.searchParams.set("serviceName", serviceName);
    url.searchParams.set("outputType", "json");
    if (session) url.searchParams.set("mgeSession", session);
    return url;
  }

  async login(): Promise<string> {
    const payload = await postJson({
      url: this.url("MobileLoginSP.login"),
      headers: {},
      body: {
        requestBody: {
          NOMUSU: { $: this.config.secrets.user },
          INTERNO: { $: this.config.secrets.password },
        },
      },
      dispatcher: this.dispatcher,
      timeoutMs: this.config.sankhya.timeoutMs,
    });
    return extractSessionId(payload);
  }

  async logout(session: string): Promise<void> {
    await postJson({
      url: this.url("MobileLoginSP.logout", session),
      headers: {},
      body: { requestBody: {} },
      dispatcher: this.dispatcher,
      timeoutMs: this.config.sankhya.timeoutMs,
    });
  }
}
