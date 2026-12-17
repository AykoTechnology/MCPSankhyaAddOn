import type { Logger } from "pino";
import { type AppConfig, loadConfig } from "./config/env.js";
import { SankhyaClient } from "./sankhya/client.js";
import { createDispatcher } from "./sankhya/http.js";
import { SankhyaAuthenticator } from "./sankhya/login.js";
import { SessionManager } from "./sankhya/session-manager.js";
import { Auditor } from "./telemetry/audit.js";
import { createLogger } from "./telemetry/logger.js";
import type { ToolDeps } from "./tools/framework.js";

export interface App {
  config: AppConfig;
  logger: Logger;
  deps: ToolDeps;
  sessions: SessionManager;
  shutdown(): Promise<void>;
}

export function createApp(config: AppConfig = loadConfig()): App {
  const logger = createLogger(config.logLevel);
  const dispatcher = createDispatcher(config);
  const sessions = new SessionManager(
    new SankhyaAuthenticator(config, dispatcher),
    config.sankhya.sessionMaxAgeMs,
  );
  const client = new SankhyaClient(config, sessions, dispatcher);
  const auditor = new Auditor(logger, config.secrets.auditHmacKey);
  return {
    config,
    logger,
    deps: { client, auditor, actor: () => "local-dev" },
    sessions,
    async shutdown() {
      await sessions.close();
      await dispatcher.close();
    },
  };
}
