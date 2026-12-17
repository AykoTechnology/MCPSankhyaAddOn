# Fase 1A — status (núcleo de identidade e perfis)

Branch `claude/phase-1-secure-mvp`. Decisões do produto: ADR-0006 (tokens do MCP vinculados ao
Entra), ADR-0007 (PostgreSQL), ADR-0008 (UI na Fase 1B).

## Entregue nesta fatia
- **Banco:** `src/db/` com porta `Db` (`pg` em produção; PGlite embarcado em dev e testes) e
  migração `001_init` (users, user_groups, profiles, profile_tools, assignments, tokens, audit_log).
- **Tokens:** `mcp_` + 256 bits, só o SHA-256 gravado, validade padrão 30 dias (máx. 90), revogação
  individual e em massa, `last_used_at`. Verificação com cache de 15 s (limite da latência de revogação).
- **Perfis/política:** negado por padrão; união de ferramentas e campos; menor `maxRecords`; máscara
  mais restrita (`last4`, `redact`). Perfil só escolhe colunas que a tool declara.
  Falha ao ler política mantém a última válida; sem histórico, nega.
- **HTTP:** `Authorization: Bearer` obrigatório em `/mcp` (401 + `WWW-Authenticate`; 403 sem perfil;
  token na query string é ignorado). `tools/list` e `outputSchema` expõem só o concedido.
  Host permitido configurável (`MCP_ALLOWED_HOSTS`); o servidor deixa de ser limitado a loopback.
- **Admin:** `AdminService` (mesmas regras para CLI e futura UI, com `audit_log`) e CLI
  `node dist/cli/admin.js` (migrate, user-add, profile-save, assign, token-create/list/revoke,
  user-disable).
- **Dev:** `MCP_DEV_TOKEN` (só `MCP_ENV=dev`) semeia um usuário com todas as tools; `stdio` só em dev.
- **Runner E2E:** gera um token aleatório por execução, envia `Authorization`, inclui os casos
  A01/A02 (sem token e token desconhecido → 401) e redige `mcp_…` das evidências. 27/27 contra o ERP simulado.

## Testes
75 testes (unit + segurança), incluindo token hasheado, expiração, revogação, usuário desativado,
isolamento entre usuários, grupos, campos/limites/máscaras, limites do admin e cache.

## Ainda na Fase 1A
Sincronização Entra (Graph) atrás de uma interface, guardas (rate limit, bulkhead por usuário,
cache com single-flight, circuit breaker), as tools da Onda 1, OpenTelemetry, recurso
`sankhya://glossary`, prompt `customer_360`, runbooks e conjunto inicial de avaliações.

## Fase 1B
UI de gestão (ADR-0008).
