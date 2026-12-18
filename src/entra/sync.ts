import type { Logger } from "pino";
import type { AdminService } from "../admin/service.js";
import type { Db } from "../db/db.js";
import type { DirectoryProvider } from "./directory.js";

export interface SyncOptions {
  tenantId: string;
  /** Entra groups whose members may use the MCP. Anyone outside them is disabled. */
  groupIds: readonly string[];
  /** Refuse to disable more than this share of active users in one run (never for < 3 users). */
  maxDisablePercent: number;
}

export interface SyncReport {
  dryRun: boolean;
  membersSeen: number;
  created: number;
  updated: number;
  disabled: number;
  reactivated: number;
  groupChanges: number;
  tokensRevoked: number;
  durationMs: number;
}

export class SyncGuardError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SyncGuardError";
  }
}

const ACTOR = "entra-sync";

interface UserRow {
  id: string;
  entra_oid: string;
  upn: string;
  display_name: string | null;
  status: "active" | "disabled";
  disabled_reason: "entra" | "admin" | null;
}

/**
 * Entra ID is the source of truth for WHO may use the MCP; the profiles decide WHAT they can see.
 * Membership of the configured groups = access allowed. Removal from the groups, or a disabled
 * account in Entra, disables the user and revokes their tokens. Safeguards:
 *  - any read error aborts the run without changing anything (a Graph outage never locks people out);
 *  - an empty directory, or one that would disable too many users at once, aborts too;
 *  - a user disabled by an administrator is never re-enabled by the sync.
 */
export class EntraSync {
  private running = false;
  private timer: NodeJS.Timeout | undefined;
  lastRun: { at: Date; ok: boolean; report?: SyncReport; error?: string } | undefined;

  constructor(
    private readonly db: Db,
    private readonly admin: AdminService,
    private readonly directory: DirectoryProvider,
    private readonly options: SyncOptions,
    private readonly logger?: Logger,
  ) {}

  async run(opts: { dryRun?: boolean } = {}): Promise<SyncReport> {
    if (this.running) throw new SyncGuardError("A sync is already running.");
    this.running = true;
    const started = Date.now();
    const dryRun = opts.dryRun === true;
    const report: SyncReport = {
      dryRun,
      membersSeen: 0,
      created: 0,
      updated: 0,
      disabled: 0,
      reactivated: 0,
      groupChanges: 0,
      tokensRevoked: 0,
      durationMs: 0,
    };
    try {
      const groupIds = this.options.groupIds.map((g) => g.toLowerCase());
      const members = await this.directory.fetchMembers(groupIds);
      report.membersSeen = members.length;
      const byOid = new Map(members.map((m) => [m.oid, m]));
      const allowed = new Set(members.filter((m) => m.enabled).map((m) => m.oid));

      const existing = await this.db.query<UserRow>(
        `select id, entra_oid, upn, display_name, status, disabled_reason
           from users where tenant_id = $1`,
        [this.options.tenantId],
      );
      const byExistingOid = new Map(existing.map((u) => [u.entra_oid, u]));
      const activeCount = existing.filter((u) => u.status === "active").length;
      const toDisable = existing.filter((u) => u.status === "active" && !allowed.has(u.entra_oid));

      if (allowed.size === 0 && activeCount > 0) {
        throw new SyncGuardError(
          "The directory returned no enabled members; refusing to disable everyone.",
        );
      }
      if (
        toDisable.length >= 3 &&
        (toDisable.length * 100) / Math.max(1, activeCount) > this.options.maxDisablePercent
      ) {
        throw new SyncGuardError(
          `Sync would disable ${String(toDisable.length)} of ${String(activeCount)} users; aborted by the safety limit.`,
        );
      }

      const groupRows = await this.db.query<{ user_id: string; group_id: string }>(
        `select ug.user_id, ug.group_id from user_groups ug
           join users u on u.id = ug.user_id where u.tenant_id = $1`,
        [this.options.tenantId],
      );
      const currentGroups = new Map<string, Set<string>>();
      for (const g of groupRows) {
        const set = currentGroups.get(g.user_id) ?? new Set<string>();
        set.add(g.group_id);
        currentGroups.set(g.user_id, set);
      }

      for (const member of members) {
        const row = byExistingOid.get(member.oid);
        if (!row && !member.enabled) continue; // never create an account that is already disabled

        let userId = row?.id;
        const changed =
          !row || row.upn !== member.upn || (row.display_name ?? undefined) !== member.displayName;
        if (changed) {
          if (!row) report.created += 1;
          else report.updated += 1;
          if (!dryRun) {
            userId = await this.admin.upsertUser(
              {
                tenantId: this.options.tenantId,
                oid: member.oid,
                upn: member.upn,
                ...(member.displayName ? { displayName: member.displayName } : {}),
              },
              ACTOR,
            );
          }
        }

        if (row && !member.enabled && row.status === "active") {
          report.disabled += 1;
          if (!dryRun) report.tokensRevoked += await this.disable(row.id);
        } else if (
          row &&
          member.enabled &&
          row.status === "disabled" &&
          row.disabled_reason === "entra"
        ) {
          report.reactivated += 1;
          if (!dryRun) await this.admin.setUserStatus(row.id, "active", ACTOR);
        }

        if (member.enabled) {
          const want = new Set(member.groups);
          const have = row ? (currentGroups.get(row.id) ?? new Set<string>()) : new Set<string>();
          if (want.size !== have.size || [...want].some((g) => !have.has(g))) {
            report.groupChanges += 1;
            if (!dryRun && userId) await this.admin.setUserGroups(userId, [...want], ACTOR);
          }
        }
      }

      for (const row of toDisable) {
        // Already counted above when Entra itself reports the account as disabled.
        if (byOid.get(row.entra_oid)?.enabled === false) continue;
        report.disabled += 1;
        if (!dryRun) report.tokensRevoked += await this.disable(row.id);
      }

      report.durationMs = Date.now() - started;
      this.lastRun = { at: new Date(), ok: true, report };
      this.logger?.info({ ...report }, "entra sync finished");
      return report;
    } catch (error) {
      const message = error instanceof Error ? error.message : "unknown error";
      this.lastRun = { at: new Date(), ok: false, error: message };
      this.logger?.error(
        { err: message },
        "entra sync failed; no user was changed after the failure",
      );
      throw error;
    } finally {
      this.running = false;
    }
  }

  /** Runs now and then every `intervalMs` (+ up to 10% jitter). Failures never stop the loop. */
  start(intervalMs: number): void {
    const tick = (): void => {
      this.run().catch(() => undefined);
      this.timer = setTimeout(tick, intervalMs + Math.random() * intervalMs * 0.1);
      this.timer.unref();
    };
    tick();
  }

  stop(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
  }

  private async disable(userId: string): Promise<number> {
    await this.admin.setUserStatus(userId, "disabled", ACTOR, "entra");
    return this.admin.revokeAllTokens(userId, ACTOR);
  }
}
