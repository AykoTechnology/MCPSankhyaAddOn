import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { AdminError, AdminService, type ProfileToolInput } from "../admin/service.js";
import { Agent } from "undici";
import { loadEntraConfig } from "../entra/config.js";
import { DirectoryError, GraphDirectory } from "../entra/directory.js";
import { EntraSync, SyncGuardError } from "../entra/sync.js";
import { openPostgres } from "../db/db.js";
import { applyGrants, provisionRoles } from "../db/access.js";
import { migrate } from "../db/migrate.js";
import { adminCatalogOptions, toolCatalog } from "../tools/catalog.js";

const USAGE = `Usage: node dist/cli/admin.js <command> [options]   (needs DATABASE_URL)

  migrate
  grants        (as the schema owner: privileges per process, see src/db/access.ts)
  release       (migrate + grants: what the deployment Job runs)
  db-provision  (as a CREATEROLE admin, once: roles for mcp, admin and migrator;
                 passwords from MCP_APP_PASSWORD, ADMIN_APP_PASSWORD, MIGRATOR_PASSWORD)
  user-add      --tenant T --oid OID --upn UPN [--name NAME]
  profile-save  --name NAME [--description TEXT] --file tools.json
                 tools.json: [{"tool":"sankhya_product_get","fields":["codProd"],"maxRecords":5}]
  assign        --profile NAME (--user ID | --group ENTRA_GROUP_ID)
  token-create  --user ID --label TEXT [--days 30]    (prints the token ONCE)
  token-list    --user ID
  token-revoke  --id TOKEN_ID
  user-disable  --user ID
  entra-sync    [--dry-run]     (needs ENTRA_*; prints counts only)
`;

const ACTOR = `cli:${process.env["USER"] ?? "unknown"}`;

async function main(): Promise<void> {
  const [command, ...rest] = process.argv.slice(2);
  const { values } = parseArgs({
    args: rest,
    options: {
      tenant: { type: "string" },
      oid: { type: "string" },
      upn: { type: "string" },
      name: { type: "string" },
      description: { type: "string" },
      file: { type: "string" },
      profile: { type: "string" },
      user: { type: "string" },
      group: { type: "string" },
      label: { type: "string" },
      days: { type: "string" },
      id: { type: "string" },
      "dry-run": { type: "boolean" },
    },
  });
  const need = (v: string | undefined, flag: string): string => {
    if (!v) throw new AdminError(`Missing --${flag}.`);
    return v;
  };

  const url = process.env["DATABASE_URL"];
  if (!command || !url) {
    process.stderr.write(USAGE + (url ? "" : "\nDATABASE_URL is not set.\n"));
    process.exitCode = 2;
    return;
  }
  const db = await openPostgres(url);
  try {
    const admin = new AdminService(db, toolCatalog(), undefined, adminCatalogOptions());
    let result: unknown;
    switch (command) {
      case "migrate":
        result = { applied: await migrate(db) };
        break;
      case "grants":
        result = await applyGrants(db);
        break;
      case "release": {
        // Migrations first, then the privileges for whatever they created.
        const applied = await migrate(db);
        result = { applied, ...(await applyGrants(db)) };
        break;
      }
      case "db-provision": {
        const pw = (name: string): string => {
          const v = process.env[name];
          if (!v) throw new AdminError(`Missing ${name} (environment variable).`);
          return v;
        };
        result = {
          roles: await provisionRoles(db, {
            mcp: pw("MCP_APP_PASSWORD"),
            admin: pw("ADMIN_APP_PASSWORD"),
            migrator: pw("MIGRATOR_PASSWORD"),
          }),
        };
        break;
      }
      case "user-add":
        result = {
          id: await admin.upsertUser(
            {
              tenantId: need(values.tenant, "tenant"),
              oid: need(values.oid, "oid"),
              upn: need(values.upn, "upn"),
              ...(values.name ? { displayName: values.name } : {}),
            },
            ACTOR,
          ),
        };
        break;
      case "profile-save": {
        const tools = JSON.parse(
          readFileSync(need(values.file, "file"), "utf8"),
        ) as ProfileToolInput[];
        result = {
          id: await admin.saveProfile(
            need(values.name, "name"),
            values.description ?? "",
            tools,
            ACTOR,
          ),
        };
        break;
      }
      case "assign": {
        const subject = values.user
          ? ({ type: "user", id: values.user } as const)
          : ({ type: "group", id: need(values.group, "user or --group") } as const);
        await admin.assign(subject, need(values.profile, "profile"), ACTOR);
        result = { ok: true };
        break;
      }
      case "token-create":
        result = await admin.createToken(
          need(values.user, "user"),
          need(values.label, "label"),
          values.days ? Number(values.days) : undefined,
          ACTOR,
        );
        break;
      case "token-list":
        result = await admin.listTokens(need(values.user, "user"));
        break;
      case "token-revoke":
        result = { revoked: await admin.revokeToken(need(values.id, "id"), ACTOR) };
        break;
      case "user-disable":
        await admin.setUserStatus(need(values.user, "user"), "disabled", ACTOR);
        result = { ok: true };
        break;
      case "entra-sync": {
        const entra = loadEntraConfig();
        if (!entra)
          throw new AdminError(
            "Set ENTRA_TENANT_ID, ENTRA_CLIENT_ID, ENTRA_CLIENT_SECRET and ENTRA_GROUP_IDS.",
          );
        const agent = new Agent({ connections: 2 });
        try {
          const sync = new EntraSync(
            db,
            admin,
            new GraphDirectory({
              tenantId: entra.tenantId,
              clientId: entra.clientId,
              clientSecret: entra.clientSecret,
              dispatcher: agent,
            }),
            {
              tenantId: entra.tenantId,
              groupIds: entra.groupIds,
              maxDisablePercent: entra.maxDisablePercent,
            },
          );
          result = await sync.run({ dryRun: values["dry-run"] === true });
        } finally {
          await agent.close();
        }
        break;
      }
      default:
        process.stderr.write(USAGE);
        process.exitCode = 2;
        return;
    }
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  } finally {
    await db.close();
  }
}

main().catch((error: unknown) => {
  process.stderr.write(
    `${
      error instanceof AdminError ||
      error instanceof SyncGuardError ||
      error instanceof DirectoryError
        ? error.message
        : "Command failed."
    }\n`,
  );
  process.exitCode = 1;
});
