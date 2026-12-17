# 10 – Fase 0: status

Atualizado em 2026-12-17.

## Entregue

| Item do roadmap | Onde | Estado |
|---|---|---|
| TypeScript strict, lint, Vitest, cobertura | `tsconfig*.json`, `eslint.config.js`, `vitest.config.ts` | Pronto |
| CI, Renovate, CODEOWNERS | `azure-pipelines.yml`, `renovate.json`, `.github/CODEOWNERS` | Pronto (CODEOWNERS com handle provisório; pipeline sem deploy/SAST) |
| MCP Streamable HTTP stateless + stdio, `healthz`/`readyz` | `src/http.ts`, `src/stdio.ts`, `src/server.ts` | Pronto |
| Allowlist de serviços (só `*.Get`) | `src/sankhya/services.ts` | Pronto |
| Cliente Sankhya + gerenciador de sessão | `src/sankhya/*` | Pronto (single-flight, 1 re-login, retry 1x, bulkhead) |
| Testes de segurança 1, 2, 3, 7 | `test/security/` | Pronto |
| Logs com redact + auditoria com HMAC | `src/telemetry/*` | Pronto |
| Primeira tool `sankhya_product_get` | `src/tools/product.ts` | Pronta, **colunas ainda não validadas no Dev** |

Verificação local: `typecheck`, `lint`, 34 testes e `build` passam; cobertura de linhas
≈ 86%. Smoke ponta a ponta (HTTP real → fake ERP) validou login, `x-api-key`,
envelope, remoção de `SENHA`, erro de filtro e auditoria sem PII.

## Pendente para fechar a Fase 0

1. **Validar contra o Sankhya Dev real** (não feito: sem acesso a credenciais/rede neste ambiente):
   - nomes das colunas de produto (`CODPROD`, `DESCRPROD`, `REFERENCIA`, `ATIVO`);
   - formato de erro de sessão expirada (`SESSION_HINT` em `src/sankhya/envelope.ts`);
   - resposta de `MobileLoginSP.logout`.
   Depois, gravar *fixture* anonimizada em `test/fixtures/`.
2. Usuário técnico de leitura em Dev e chave dedicada (requisito A1 do add-on).
3. Rodar o MCP Inspector contra o Dev (critério de aceite).
4. Trocar o handle do CODEOWNERS.
5. Tracing OpenTelemetry (hoje só logs/auditoria); entra com métricas na Fase 1.

## Atualização — imagem e E2E (2026-12-17)

- `Dockerfile` (distroless, não-root) e `.github/workflows/image.yml` (verify → build → push
  em `ghcr.io/aykotechnology/mcpsankhyaaddon`, SBOM + provenance). **A imagem ainda não foi
  construída**: este ambiente não tem daemon Docker; o primeiro build acontece no GitHub.
- `scripts/e2e/run.mjs`, `docs/testing/e2e-scenario.md` e `prompts/e2e-evidence.md`:
  25 verificações (servidor, tool, hardening, desempenho, logs). Validado aqui apenas contra
  um ERP **simulado** com segredos falsos (25/25, nenhum segredo nas evidências).
- Execução contra Dev/Quality reais: **pendente**, depende da rede local da Ayko.
- Coleção Postman confirmou o envelope e as colunas `CODPROD/DESCRPROD/REFERENCIA`
  (sem `ATIVO` no exemplo publicado) e os erros 400/401/403/422.
