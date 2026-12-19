# MCP Sankhya Add-on (Ayko Connect)

Servidor **MCP (Model Context Protocol)** que expõe, como *tools* de **consulta somente
leitura**, os services `Get` do add-on **Ayko Connect**
([AykoTechnology/SankhyaAddOn](https://github.com/AykoTechnology/SankhyaAddOn)) para o
**segundo cérebro** da Ayko e para outros clientes MCP autorizados.

> Estado: **Fases 0, 1A, 1B e a base da Fase 2 estão na `main`**: 8 tools da Onda 1, tokens emitidos
> pelo MCP e ligados ao Entra ID, perfis em PostgreSQL, UI de gestão, duas imagens (`mcp` e `admin`),
> manifests do Kubernetes interno, pipeline de release, alertas e um login de banco por processo.
> **Ainda não foi implantado em nenhum cluster**: o primeiro `docker build`, a aplicação dos manifests e
> a validação com o Entra real dependem de ambiente de vocês. O que falta está em
> [13 – Fase 2: status](docs/blueprint/13-fase-2-status.md). Roadmap completo: [08](docs/blueprint/08-roadmap.md).

## Em uma frase

Um gateway MCP *stateless*, em TypeScript, que autentica o usuário com um **token pessoal emitido
pelo próprio MCP e ligado à conta do Entra ID** (ADR-0006), autoriza cada tool e cada campo por
**perfis em PostgreSQL** editados numa UI de gestão (ADR-0007/0008), chama apenas uma *allowlist* de
`<Service>.Get` do Ayko Connect com uma credencial técnica guardada em Secret do Kubernetes, limita
volume e campos, mascara dados pessoais e devolve resultados estruturados e auditados.

```text
Segundo cérebro / cliente MCP
   │  MCP 2025-11-25 · Streamable HTTP · Bearer (token mcp_… emitido pelo MCP)
   ▼
MCP Sankhya Gateway (este projeto)
   │  perfil do usuário → validação → rate limit → cache → circuit breaker
   │  allowlist de serviceName *.Get · mgeSession + x-api-key (Secret do Kubernetes)
   ▼
Sankhya OM / Ayko Connect  (/aykoconnect/service.sbr?serviceName=Ayko...SP.Get)
```

## Desenvolvimento

Padrão do projeto: **inglês** em código, tools, campos, erros, logs, testes e commits
(ver [AGENTS.md](AGENTS.md)). Node.js ≥ 22.12.

```bash
npm ci
cp config/.env.example .env.local   # preencha com o usuário técnico de LEITURA do Dev
# gere um token de desenvolvimento e coloque em MCP_DEV_TOKEN (só vale com MCP_ENV=dev):
#   node -e "console.log('mcp_'+require('crypto').randomBytes(32).toString('base64url'))"
set -a; . ./.env.local; set +a
npm run dev:http                    # http://127.0.0.1:8080/mcp  (healthz, readyz); banco embarcado (PGlite)
npm run dev:stdio                   # transporte stdio (só dev), p/ MCP Inspector
npm run dev:admin                   # UI de gestão (config/.env.admin-ui.example; login de teste: scripts/dev-oidc.mjs)
npm run typecheck && npm run lint && npm run format && npm test
```

Todas as chamadas a `/mcp` exigem `Authorization: Bearer <token>`. Em dev, o `MCP_DEV_TOKEN` cria um
usuário local com todas as tools; fora de dev o token vem da UI (ou da CLI `node dist/cli/admin.js`).

Imagens de contêiner (duas, ADR-0009): `docker build --target mcp -t mcp-sankhya .` e
`docker build --target admin -t mcp-sankhya-admin .`. O workflow `.github/workflows/image.yml`
publica em `ghcr.io/aykotechnology/mcpsankhyaaddon` quando a cobrança do Actions estiver ativa. Execução
E2E com evidências (constrói a imagem localmente): `node scripts/e2e/run.mjs --target quality`
(ver [cenário](docs/testing/e2e-scenario.md)); contra produção, ver
[roteiro de produção](docs/testing/production-run.md). Implantação: [deploy/k8s](deploy/k8s/README.md).

Teste manual com o MCP Inspector: `npx @modelcontextprotocol/inspector` e aponte para
`http://127.0.0.1:8080/mcp` (Streamable HTTP, cabeçalho `Authorization: Bearer <MCP_DEV_TOKEN>`).

## Documentação

| Documento | Conteúdo |
|---|---|
| [01 – Visão e escopo](docs/blueprint/01-visao-e-escopo.md) | Objetivo, personas, escopo, fora de escopo, premissas |
| [02 – Arquitetura](docs/blueprint/02-arquitetura.md) | Componentes, fluxo de uma chamada, stack, estrutura do código |
| [03 – Segurança](docs/blueprint/03-seguranca.md) | Modelo de ameaças, autenticação, autorização, LGPD, prompt injection |
| [04 – Catálogo de tools](docs/blueprint/04-catalogo-de-tools.md) | Tools, escopos, filtros obrigatórios, mapeamento para os services |
| [05 – Resiliência e consumo](docs/blueprint/05-resiliencia-e-consumo.md) | Limites, cache, timeouts, proteção do Sankhya, orçamento de tokens |
| [06 – Observabilidade e operação](docs/blueprint/06-observabilidade-e-operacao.md) | Logs, métricas, traces, auditoria, deploy, SLOs, runbooks |
| [07 – Qualidade e testes](docs/blueprint/07-qualidade-e-testes.md) | Pirâmide de testes, evals de LLM, testes de segurança, CI |
| [08 – Roadmap](docs/blueprint/08-roadmap.md) | Fases, entregas e critérios de aceite |
| [09 – Requisitos para o add-on](docs/blueprint/09-requisitos-para-o-addon.md) | Mudanças recomendadas no SankhyaAddOn |
| [10 – Fase 0: status](docs/blueprint/10-fase-0-status.md) | Fundação: o que foi entregue e validado no Quality |
| [11 – Fase 1A: status](docs/blueprint/11-fase-1a-status.md) | Tokens, perfis, 8 tools, proteções de uso, Entra, telemetria, evals |
| [12 – Fase 1B: status](docs/blueprint/12-fase-1b-status.md) | UI de gestão: login, perfis, tokens, atribuições, aprovação, operação |
| [13 – Fase 2: status](docs/blueprint/13-fase-2-status.md) | Imagens, Kubernetes, pipeline, Secrets, alertas, papéis de banco |
| [14 – Chart Helm + ARC](docs/blueprint/14-plano-helm-arc.md) | Plano e implementação do chart Helm (`deploy/helm/`) e do deploy por ARC (`deploy/arc/`): divergências, impactos, pendências (nunca aplicado num cluster) |
| [15 – Checklist de go-live](docs/blueprint/15-checklist-go-live.md) | O que falta para ligar em produção (etapa de testes e uso real): bloqueadores, pré-requisitos externos, teste em laboratório, segurança, operação e ordem sugerida |
| [16 – Plano de backup do PostgreSQL](docs/blueprint/16-plano-backup-postgresql.md) | O que proteger, RPO/RTO, opções avaliadas, desenho (dump cifrado e imutável), restauração, entregas e decisões em aberto |
| [Runbooks](docs/runbooks/README.md) | Operação: ERP fora, credenciais, revogação, kill switch, LGPD, add-on, deploy |
| [Cenário E2E e evidências](docs/testing/e2e-scenario.md) | Teste contra o Sankhya real (Dev/Quality), imagem e coleta de evidências |
| [Roteiro em produção](docs/testing/production-run.md) | Validação do contrato contra o ERP de produção, sem gravar dado de negócio |
| [Subida da etapa de testes](docs/testing/test-stage-install.md) | Instalação manual do chart num cluster interno (sem ARC), usuário, perfil e token pela CLI, e a verificação |
| [Comandos da implantação](docs/testing/test-stage-commands.md) | Sequência completa, do zero, com nomes sugeridos: namespace, CA do ERP, Secrets, arquivo de valores gerado de variáveis, Helm, UI e CLI |
| [Avaliações com modelo](docs/testing/evals.md) | Conjunto de evals (`evals/wave1.json`) e como executá-lo |
| [Prompt de execução E2E](prompts/e2e-evidence.md) | Prompt para Claude CLI / Antigravity executar o cenário localmente |
| [ADRs](docs/adr/) | Decisões de arquitetura registradas |
| [deploy/](deploy/k8s/README.md) | Kubernetes (`deploy/k8s`), banco (`deploy/db`), alertas (`deploy/observability`), compose de dev |
| [config/](config/) | Exemplos de variáveis de ambiente (dev, UI, produção); `tool-policy.example.yaml` é histórico |

## Princípios inegociáveis

1. **Somente leitura.** Nenhum `CreateEvent`, `UpdateEvent` ou `DeleteEvent` é
   alcançável — nem por configuração.
2. **Nada de consulta sem filtro.** O add-on lista o domínio inteiro quando não há
   filtro; toda tool exige ao menos um identificador.
3. **Sem repasse de token.** O token do usuário nunca chega ao Sankhya; a credencial
   técnica nunca chega ao cliente.
4. **Mínimo de dados.** Campos por tool em *allowlist* (e por perfil), PII mascarada, credenciais e
   salário nunca retornam.
5. **Tudo auditado.** Quem chamou, qual tool, com que filtros (com hash), quantos
   registros, quanto tempo.
