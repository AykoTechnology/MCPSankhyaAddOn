# AGENTS.md — MCPSankhyaAddOn

Guia para agentes de IA (Claude Code, Codex etc.) que trabalham neste repositório.

## O que é

Servidor MCP somente leitura sobre os services `Get` do add-on Ayko Connect
(`AykoTechnology/SankhyaAddOn`). Estado atual: implementação das Fases 0, 1A, 1B e da base da Fase 2
(ver os documentos de status 10 a 13 em `docs/blueprint/`); ainda não implantado em cluster. Leia `README.md` e `docs/blueprint/`
antes de propor código. Os documentos 02, 03 e 05 são o desenho original: onde divergem do código,
valem os ADRs 0006–0009 e os documentos de status.

## Regras que não podem ser quebradas

1. Nunca adicionar chamada a `CreateEvent`, `UpdateEvent`, `DeleteEvent` ou qualquer
   service fora da *allowlist* em `src/sankhya/services.ts` (ADR-0003).
2. Nunca permitir que entrada de tool defina `serviceName`, URL, contexto ou `expand`
   livre.
3. Toda tool exige filtro identificador; nada de listagem do domínio (ADR-0005).
4. Nunca repassar o token do usuário ao Sankhya, nem retornar/logar `x-api-key`,
   `mgeSession`/`jsessionid`, senhas ou PII sem mascaramento.
5. Segredos só via cofre (Secrets nativos do Kubernetes, `deploy/k8s/README.md`); nunca em código, `.env` versionado, testes ou docs.
6. Mudanças em `src/auth/**`, `src/policy/**`, `src/admin/**`, `src/db/**`, `src/entra/**`,
   `src/sankhya/services.ts` e `src/data/sanitize.ts` exigem testes de segurança atualizados. A política
   de acesso vive no PostgreSQL (ADR-0007); `config/tool-policy.example.yaml` é só histórico.
7. Tokens são emitidos pelo MCP (ADR-0006): só o SHA-256 é gravado; o texto do token aparece uma
   única vez e nunca vai para log, auditoria, teste ou doc. Perfis (ADR-0007) só escolhem entre
   colunas que a tool declara; a UI nunca amplia o que o código permite. `createMcpServer`
   exige `grants` explícitos; `fullGrants()` é só para dev/teste. Migrações são append-only.

## Fonte dos contratos

O contrato do add-on está em `SankhyaAddOn/docs/connect/openapi.yaml` e nos
`*LookupRequestDTO`. Ao mudar uma tool, atualize `docs/blueprint/04-catalogo-de-tools.md`,
os testes de contrato e o conjunto de evals.

## Language standard

English is the development standard: code, identifiers, tool names (`sankhya_<domain>_get`), tool descriptions, input/output field names, error codes, scopes, config keys, logs, tests and commit messages. ERP domain codes keep their Sankhya names (`codParc`, `nunota`). The blueprint prose in `docs/` stays pt-BR until translated.

## Management UI (`src/admin/ui/**`)
Separate process from `/mcp`, server-rendered, no inline script or style (the CSP forbids both), every
dynamic value through `esc()`, every state-changing route behind a session, a same-origin `Origin` and
the per-session CSRF token. `scripts/dev-oidc.mjs` signs anybody in with no password: development and
tests only, loopback only, never deployed. Changes here need the admin UI security tests updated.
Keep `Referrer-Policy: same-origin`: under `no-referrer` browsers send `Origin: null` on form POSTs and every state-changing click is refused. Check header or form changes in a real browser, not only with the test client.

## Database roles (`src/db/access.ts`, `deploy/db/`)
One database login per process (`mcp_app`, `admin_app`, `mcp_migrator`). `ACCESS` is the single source of what each may do; `audit_log` is append-only for the application. A migration that adds a table must add its entry to `ACCESS` in the same change (the `release` step refuses to run otherwise), and any change to `ACCESS` needs `test/security/db-roles.test.ts` updated: the data plane writes only `tokens.last_used_at`, and the UI never gets `update`/`delete` on `audit_log` or DDL.

## Images and processes (`Dockerfile`, `deploy/`)
Two images from one build (ADR-0009): `mcp` (data plane) and `admin` (management UI + CLI). The data
plane must never import `src/admin/ui/**` or `src/cli/**`; the UI must never import the MCP transport
or `sankhya/login.ts`. The Entra directory sync lives in the UI process (`src/admin/ui/sync.ts`), never in `/mcp`. The `rm` lists in the `Dockerfile` are checked against the import
graph, so change both together. Never put a secret in `ENV`/`ARG`; keep the base images pinned by digest,
the user numeric and non-root, and application files root-owned. Outside dev the data plane does not run
migrations (`MCP_AUTO_MIGRATE=false`): they are a separate step with the `admin` image. Changes here need
`test/security/process-separation.test.ts` and `test/unit/container.test.ts` updated. `deploy/k8s/**` (internal cluster, no public exposure, no Secret objects in Git, UI with no route to the ERP) needs `test/unit/k8s.test.ts` and `test/unit/k8s-secrets.test.ts` updated (Secrets are native Kubernetes Secrets, one per process, created from env files kept outside the repo and checked with `scripts/k8s/check-secret-env.mjs`). `.github/workflows/image.yml` (publish only from `main`/`v*`, scan before push, sign by digest, no cluster credentials, no `latest`) needs `test/unit/pipeline.test.ts` updated.

## Helm chart and ARC deploy (`deploy/helm/`, `deploy/arc/`, `.github/workflows/deploy.yml`)
The chart (`deploy/helm/mcp-sankhya`) describes the same two processes as `deploy/k8s/` plus an in-cluster PostgreSQL;
use one of the two in a namespace, never both, and keep the two Deployments equal (`test/unit/helm.test.ts` compares them).
Release and namespace are both `mcp-sankhya` (the chart refuses anything else). Images by digest only, never a tag. Never
put a credential in `values*.yaml`; `mcp-secrets` and `admin-secrets` are made by hand (no `DATABASE_URL`, checked with
`scripts/k8s/check-secret-env.mjs --chart`), the database Secrets are generated by the chart and kept (`resource-policy: keep`).
The migration Jobs are Helm hooks: the first install runs WITHOUT `--wait` (post-install hooks run after the resources),
upgrades migrate in `pre-upgrade`. Never apply the output of `helm template` (it holds throw-away passwords).
`deploy.yml` is separate from `image.yml` on purpose: `image.yml` builds, signs and holds no cluster credentials;
`deploy.yml` never builds, runs only by hand from `main` behind the `production` environment, verifies both signatures with
`cosign` before touching the cluster, and uses the runner Pod's own ServiceAccount (a namespaced `Role`, no `ClusterRole`).
It only reads key NAMES of the hand-made Secrets, never values. A new kind in the chart needs the `Role` in
`deploy/arc/rbac.yaml` extended in the same change (a test enforces it). Changes here need `test/unit/helm.test.ts`,
`test/unit/deploy-workflow.test.ts` and `test/unit/k8s-secrets.test.ts` updated. An internal CA for the ERP is trusted only through `SANKHYA_CA_FILE` (ERP client only, public certificates, validated at start-up), never by switching certificate verification off or by widening `NODE_EXTRA_CA_CERTS`; changes need `test/security/erp-ca.test.ts`. Never applied to a cluster yet;
no backup of the in-cluster PostgreSQL (pending: not a blocker for the first production test stage, a blocker for real use; conditions in `docs/blueprint/15-checklist-go-live.md`). See `docs/blueprint/14-plano-helm-arc.md`, section 7.

