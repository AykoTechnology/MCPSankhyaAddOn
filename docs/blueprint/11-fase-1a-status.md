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

## Fatia 2 — as 8 tools da Onda 1
`sankhya_partner_get`, `_contact_get`, `_product_get`, `_service_get`, `_business_group_get`,
`_contract_get`, `_opportunity_get`, `_seller_get`. Projeções em inglês, filtro obrigatório,
limites de filhos (10 contatos, 50 itens, 20 ocorrências), máscaras `cpf|email|last4|redact` com
suporte a colunas de filhos, e `sources` por tool. 99 testes passam. As colunas ainda **não foram
confirmadas** contra o Quality: rode os casos W01–W07 (ver `prompts/e2e-evidence.md`).

## Cobertura de colunas no Quality real (2026-12-18, casos W01–W07)

| Tool | Resultado | Ajuste feito |
|---|---|---|
| partner | colunas ok; contatos sem `CARGO` e `TELEFONE` | contatos agora `codContato, name, email, active` |
| contact | sem `CARGO`, `TELEFONE`, `CPF`, `CNPJ` | saída `email, active, personType` (filtros por `document`/`phone` mantidos) |
| service | ok (136 colunas) | — |
| business group | ok (3 colunas) | — |
| contract | sem `AD_OPPORIGEM`, `OBSERVACOES`, `prices.AD_PERCDESC` | cabeçalho + `partnerName`, `adjustmentFrequency`; itens com quantidade, valor e meses; ocorrências com descrição |
| seller | ok (24 colunas) | — |
| opportunity | com `idOpp` 3056: sem `DATAINICIOCONTRATO`, `DATAFIMCONTRATO`, `ORIGEM`, `CONGELADA`, `DATACANCELAMENTO`, `TIPOOPORTUNIDADE` | removidos; mantidos cabeçalho (21 colunas reais) e itens. O add-on também devolve `contracts` (não projetado) |

Datas chegam como `2019-06-01T00:00:00` e são repassadas como texto.
O telefone do contato não é devolvido pelo add-on no Quality (a coluna `TELEFONE` não vem), então
o filtro `phone` depende de o add-on casar por outro campo: validar com um número real.

## Ainda na Fase 1A
Sincronização Entra (Graph) atrás de uma interface, guardas (rate limit, bulkhead por usuário,
cache com single-flight, circuit breaker), as tools da Onda 1, OpenTelemetry, recurso
`sankhya://glossary`, prompt `customer_360`, runbooks e conjunto inicial de avaliações.

## Fase 1B
UI de gestão (ADR-0008).
