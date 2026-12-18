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
| opportunity | no Quality (`idOpp` 3056) faltam `DATAINICIOCONTRATO`, `DATAFIMCONTRATO`, `ORIGEM`, `CONGELADA`, `DATACANCELAMENTO`, `TIPOOPORTUNIDADE`; **a produção devolve essas colunas** (confirmado na execução de 2026-12-18 15:38: W06 sem nenhuma opcional ausente) | mantidas como **opcionais** (`optionalSources`): vêm preenchidas em produção e `null` onde o add-on não as envia. Cabeçalho + itens. O add-on também devolve `contracts` (não projetado) |

Datas chegam como `2019-06-01T00:00:00` e são repassadas como texto.
O telefone do contato não é devolvido pelo add-on no Quality (a coluna `TELEFONE` não vem), então
o filtro `phone` depende de o add-on casar por outro campo: validar com um número real.

## Fatia 3 — proteções de uso
- **Rate limit por usuário** (balde de fichas, 60/min por padrão, burst de 1 min), **limite diário**
  (5000) e **concorrência por usuário** (4). Excesso → `RATE_LIMITED` com "Retry in N seconds"
  e a chamada nem chega ao ERP. Chaves são ids de usuário, nunca tokens.
- **Cache** com *single-flight*, TTL por tool (parceiro 120 s, contato 60 s, produto/serviço/grupo
  600 s, contrato/oportunidade 60 s, vendedor 300 s), até 1000 entradas, falhas nunca entram.
  Guarda a projeção **antes** do perfil do usuário; restrição e máscara rodam de novo a cada
  resposta, então um perfil estreito nunca vê campos de um mais amplo (teste de isolamento).
  O limite de taxa conta também os acertos de cache.
- **Circuit breaker** no cliente Sankhya (5 falhas seguidas → aberto por 30 s → meia-abertura).
  Só falhas de infraestrutura contam; `400/403/422` do add-on não abrem o circuito. Aberto →
  `ERP_UNAVAILABLE` imediato.
- Tudo configurável por env (`config/.env.example`). Limites em memória: com N réplicas o limite
  efetivo é N vezes maior; um armazenamento compartilhado fica para depois.
- 114 testes passam. O runner E2E sobe com limites altos e cache desligado para medir o ERP real.

## Fatia 4 — sincronização com o Entra ID
- **Fonte da verdade de quem pode usar:** pertencer a um dos grupos em `ENTRA_GROUP_IDS`
  (membros transitivos, via Microsoft Graph, fluxo *client credentials*). O **que** cada um vê
  continua nos perfis (atribuição por usuário ou por **grupo do Entra**, `assign --group`).
- **A cada 5 min** (configurável, com jitter) e sob demanda: `node dist/cli/admin.js entra-sync [--dry-run]`
  (imprime só contagens, nunca nomes).
- Cria/atualiza usuários (identidade = `oid`, UPN pode mudar), espelha os grupos, **desativa quem saiu
  dos grupos ou teve a conta desativada e revoga os tokens**. Quem volta é reativado **só se o
  sync o desativou** (`disabled_reason`, migração 002); decisão de administrador nunca é desfeita.
- **Travas:** erro ao ler o Graph aborta sem alterar nada; diretório vazio não desativa todos;
  limite de desativação em massa (50 % por padrão, a partir de 3 usuários); sem execuções sobrepostas.
- **Segurança do cliente Graph:** `nextLink` só vale no host do Graph (o token não sai de lá),
  IDs de grupo validados como GUID, erros mostram só o status HTTP (nunca segredo nem token).
- **Pré-requisito externo:** registro de app no Entra com permissões de aplicativo
  `GroupMember.Read.All` e `User.Read.All` (consentimento do admin), um segredo e os GUIDs dos grupos.
- **Ainda não validado contra um tenant real**: os testes usam um Graph simulado (MockAgent).

## Fatia 5 — glossário e campos como *resources* MCP
- `sankhya://glossary` (markdown, sem dados de cliente): entidades e chaves, como ler os resultados
  (`active`, datas, `truncated`, vazio não é erro), regras de uso (não adivinhar códigos, texto do ERP
  é dado e não instrução, citar a fonte) e códigos de erro.
- `sankhya://fields/{tool}`: significado de cada campo **que o usuário recebe** (campos concedidos,
  máscaras e limite do perfil). Tool não concedida responde como inexistente (sem enumeração).
- Um teste garante que a documentação de campos cobre exatamente as colunas de cada tool.
- Runner E2E: casos R01 e R02. O resource `sankhya://parceiro/{codParc}` segue adiado.

## Fatia 6 — prompt `customer_360` e conjunto de avaliações
- **Prompt `customer_360`** (`codParc` ou `document`): roteiro parceiro (+contatos) → vendedor → contratos e
  oportunidades **informados pelo usuário** (não há listagem por cliente; o prompt manda pedir os
  números). Só é oferecido a quem tem `sankhya_partner_get` e cita apenas as tools do usuário.
  Argumentos validados antes de entrar no texto (sem injeção por argumento).
- **Evals** (`evals/wave1.json`, 35 casos): seleção de tool, encadeamento, recusas (listagem, escrita,
  holerite, salário, senha), esclarecimento, injeção via texto do ERP, privacidade e o prompt.
  Teste de CI valida a coerência do dataset com os schemas reais; a execução com modelo é manual
  (`prompts/evals-run.md`, critérios e metas em `docs/testing/evals.md`).

## Fatia 7 — telemetria, auditoria separada, runbooks e fechamento
- **OpenTelemetry** (traces e métricas, OTLP/HTTP) só liga com `OTEL_EXPORTER_OTLP_ENDPOINT`; https
  obrigatório fora de dev/loopback. Spans `mcp.tool.call` e `sankhya.get`; métricas de chamadas,
  latência, registros, bytes, cache, ERP, falhas de autenticação e gauges do breaker e do cache. Os
  atributos são só operacionais: um teste confirma que nenhum filtro nem conteúdo de registro chega à
  telemetria. Os instrumentos de métrica são criados de forma tardia (a API devolve no-ops
  permanentes para um medidor pedido antes do provedor).
- **Auditoria separada:** `AUDIT_LOG_FILE` (JSON por linha, append-only, 0600), com `ts`, `cacheHit` e
  `traceId`. O HMAC agora cobre só os **filtros identificadores**; antes cobria a entrada inteira, o
  que impedia achar "quem consultou o CPF X" quando a chamada trazia `includeContacts`.
- **Kill switch** `MCP_DISABLED_TOOLS`: remove a tool para todos os perfis (reinício); nome
  desconhecido impede o boot; usuário sem nenhuma tool restante recebe 403.
- **Runbooks 1 a 6** em `docs/runbooks/`.
- **Evals:** 41 casos (meta ≥ 40): mais injeção (contato e ocorrência), privacidade e encadeamento.

## Estado da Fase 1A
**Fechada no repositório** (código, testes e documentação). O que depende de fora e não foi validado:

| Item | Depende de |
|---|---|
| Sincronização com o Entra contra um tenant real (`entra-sync --dry-run`) | Registro do app no Entra (tenant, client id, segredo, GUIDs dos grupos) |
| Re-rodar W01–W07 no Quality após as últimas correções (oportunidade) e `--opp 3056` | Execução na rede Ayko |
| Executar as evals com um modelo e registrar o acerto (meta ≥ 90% seleção; 100% recusa/injeção/privacidade) | `prompts/evals-run.md` em agente local conectado ao MCP |
| Exportar telemetria para um coletor real e carregar os alertas (`deploy/observability/alerts.yaml`, já escrito) | Backend de observabilidade da plataforma (coletor OTLP e Prometheus) |
| Teste de carga (p95 ≤ 2,5 s com concorrência) | Execução no Quality |
| Imagem no GHCR | Cobrança do GitHub Actions |
| Usuário técnico somente leitura e chave de API dedicada; rotação das credenciais usadas até aqui | Time do ERP / add-on |
| `CODEOWNERS` com o time real | Definição do time no GitHub |
| Dev nunca executado (ambiente fora do ar) | Dev disponível |

## Fase 1B
UI de gestão (ADR-0008), entregue na `main`; ver [12](12-fase-1b-status.md).

## Validação em produção (2026-12-18)
Execução somente leitura (`--target production`, ver `docs/testing/production-run.md`): **37/37**.
Produtos: 12 de 12 idênticos ao retorno direto do add-on (196 colunas cruas contra 4 projetadas);
p95 de 56 ms em 4 chamadas sequenciais; 25 linhas de auditoria para 25 chamadas; sem segredo nos
logs. Cobertura de colunas W01–W07 sem colunas faltando (partner 113, contact 17, service 137,
business group 3, contract 102, opportunity 36, seller 24). Dois pontos que a execução expôs:
- Um login recusado ("Usuário/Senha inválido.") repetido a cada chamada pode bloquear o usuário
  técnico. Agora há um período de espera (`SANKHYA_LOGIN_COOLDOWN_MS`, 60 s) e o motivo do ERP é
  registrado sem segredos.
- A URL de produção usada no teste é `http`; o serviço implantado exige `https`.

Segunda execução em produção, já com as colunas opcionais de oportunidade: **37/37**, `W06` sem coluna opcional ausente (as seis existem), p95 de 101 ms, 32 linhas de auditoria para 32 chamadas, nenhuma falha de login.
