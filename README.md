# MCP Sankhya Add-on (Ayko Connect)

Servidor **MCP (Model Context Protocol)** que expõe, como *tools* de **consulta somente
leitura**, os services `Get` do add-on **Ayko Connect**
([AykoTechnology/SankhyaAddOn](https://github.com/AykoTechnology/SankhyaAddOn)) para o
**segundo cérebro** da Ayko e para outros clientes MCP autorizados.

> Estado: **Fase 0 (fundação)** em andamento — esqueleto MCP, cliente Sankhya com
> allowlist, gerenciador de sessão e a primeira tool (`sankhya_product_get`). Ainda **sem
> autenticação de usuário** (Fase 1): só roda em loopback. Veja o [roadmap](docs/blueprint/08-roadmap.md).

## Em uma frase

Um gateway MCP *stateless*, em TypeScript, que autentica o usuário via OAuth 2.1
(IdP corporativo), autoriza cada tool por escopo, chama apenas uma *allowlist* de
`<Service>.Get` do Ayko Connect com uma credencial técnica guardada em cofre, limita
volume e campos, mascara dados pessoais e devolve resultados estruturados e auditados.

```text
Segundo cérebro / cliente MCP
   │  MCP 2025-11-25 · Streamable HTTP · Bearer (OAuth 2.1, audience = este servidor)
   ▼
MCP Sankhya Gateway (este projeto)
   │  authz por escopo → validação → rate limit → cache → circuit breaker
   │  allowlist de serviceName *.Get · mgeSession + x-api-key (cofre)
   ▼
Sankhya OM / Ayko Connect  (/aykoconnect/service.sbr?serviceName=Ayko...SP.Get)
```

## Desenvolvimento (Fase 0)

Padrão do projeto: **inglês** em código, tools, campos, erros, logs, testes e commits
(ver [AGENTS.md](AGENTS.md)). Node.js ≥ 22.12.

```bash
npm ci
cp config/.env.example .env.local   # preencha com o usuário técnico de LEITURA do Dev
set -a; . ./.env.local; set +a
npm run dev:http                    # http://127.0.0.1:8080/mcp  (healthz, readyz)
npm run dev:stdio                   # transporte stdio, p/ MCP Inspector
npm run typecheck && npm run lint && npm test
```

Imagem de contêiner: `docker build -t mcp-sankhya .` (o GitHub Actions também publica em
`ghcr.io/aykotechnology/mcpsankhyaaddon`, quando a cobrança do Actions estiver ativa). Execução E2E
com evidências (constrói a imagem localmente):
`node scripts/e2e/run.mjs --target quality` (ver [cenário](docs/testing/e2e-scenario.md)).

Teste manual com o MCP Inspector: `npx @modelcontextprotocol/inspector` e aponte para
`http://127.0.0.1:8080/mcp` (Streamable HTTP).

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
| [10 – Fase 0: status](docs/blueprint/10-fase-0-status.md) | O que foi entregue e o que falta para fechar a fase |
| [Cenário E2E e evidências](docs/testing/e2e-scenario.md) | Teste contra o Sankhya real (Dev/Quality), imagem no GHCR e coleta de evidências |
| [Prompt de execução E2E](prompts/e2e-evidence.md) | Prompt para Claude CLI / Antigravity executar o cenário localmente |
| [ADRs](docs/adr/) | Decisões de arquitetura registradas |
| [config/](config/) | Exemplos de política de tools e variáveis de ambiente |

## Princípios inegociáveis

1. **Somente leitura.** Nenhum `CreateEvent`, `UpdateEvent` ou `DeleteEvent` é
   alcançável — nem por configuração.
2. **Nada de consulta sem filtro.** O add-on lista o domínio inteiro quando não há
   filtro; toda tool exige ao menos um identificador.
3. **Sem repasse de token.** O token do usuário nunca chega ao Sankhya; a credencial
   técnica nunca chega ao cliente.
4. **Mínimo de dados.** Campos por tool em *allowlist*, PII mascarada, credenciais e
   salário nunca retornam.
5. **Tudo auditado.** Quem chamou, qual tool, com que filtros (com hash), quantos
   registros, quanto tempo.
