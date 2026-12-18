# 10 – Fase 0: status

Atualizado em 2026-12-17. **Documento histórico da Fase 0** (a fase foi concluída; o CI principal hoje é
`.github/workflows/image.yml`, ver [13](13-fase-2-status.md)).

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

## Primeira execução real — Quality (2026-12-17)

Evidência: `quality-2026-12-17T21-40-44-627Z.tar.gz` (19/25 antes das correções).

Confirmado no Sankhya real:
- Login técnico, `x-api-key`, envelope e `*.Get` funcionam; `readyz` = ready; latência ≈ 60 ms.
- Colunas de produto `CODPROD`, `DESCRPROD`, `REFERENCIA` e `ATIVO` existem (`S`/`N`).
- O `Get` de produto no Quality devolve **todas as colunas** do produto (≈100): a projeção do
  MCP para 4 campos é necessária. Não há `AD_AYKO_CONFIG_FIELD` ativo para `GET_PRODUCT`.
- `Get` sem filtro devolveu **exatamente 500 produtos**: possível teto não documentado do
  add-on (relevante para o requisito B1 de paginação).
- `CODPROD = 0` é o produto "sem produto" (`<sem descrição>`, referência `0`): a tool rejeita
  `codProd` ≤ 0 de propósito; o runner agora escolhe um produto real.

Achados corrigidos:
1. **Encoding**: resposta em ISO-8859-1 era lida como UTF-8 (`descri��o`). `decodeBody`
   (`src/sankhya/http.ts`) honra o charset declarado e cai para Windows-1252 quando o corpo não
   é UTF-8 válido; coberto por testes.
2. Runner: escolha de amostra (`CODPROD > 0`), contagem de auditoria só para chamadas que chegam
   ao handler, `gitSha` com fallback fora de checkout, instalação automática de dependências.

Pendente: nova execução em Quality e execução em Dev.

## Segunda execução real — Quality (2026-12-17 21:58): 25/25

Modo descoberta (sem `--codprod`), runner anterior ao T11.

- **25/25 passaram**: login, tool, projeção idêntica ao registro do add-on (T02), argumentos
  injetados ignorados (T07), p50 81 ms / p95 103 ms em 8 chamadas, 12 concorrentes ok (max 202 ms),
  25 auditorias para 25 chamadas, logs sem segredo.
- O add-on devolve **126 colunas** por produto; o MCP entrega 4.
- **Teto confirmado no `Get` sem filtro:** 500 linhas, `CODPROD` de 0 a 499 distintos, enquanto
  existem produtos acima disso (ex.: 4450–4455, 4637). A listagem é cortada em 500 por ordem de
  código — reforça o requisito B1 (paginação) e prova que não se deve confiar em listagem sem filtro.
- Apenas 1 em 500 produtos tem `REFERENCIA`: o filtro por `reference` tem utilidade limitada
  nesse ambiente (T03 ficou *skipped*). Considerar `codProd` como chave principal.

Pendente: Quality com `--codprod` (T11, 12 produtos reais) e Dev.

## Terceira execução real — Quality (2026-12-17 21:59): 26/26 com 12 produtos reais

`--codprod` com os 12 produtos das planilhas "Item Nota/Pedido".

- B01: os 12 códigos existem no Quality (1 linha cada; **135 a 198 colunas** por produto, varia
  com o tipo de produto).
- **T11: os 12 registros do MCP são idênticos ao retorno direto do add-on** (código, descrição,
  referência, ativo). Latência por produto 58–133 ms; p95 de 8 chamadas 130 ms; 12 concorrentes
  ok (máx 240 ms); 37 auditorias para 37 chamadas.
- Fixture gravada em `test/fixtures/product-get.quality.json` com teste de projeção.

**Achado para o add-on:** o travessão (–, U+2013) chega como `?` no retorno **do próprio add-on**
(ex.: `Hosting ? vCPUs`, na planilha é `Hosting – vCPUs`). Acentos latinos funcionam, então a
resposta está em ISO-8859-1/Windows-1252 e perde caracteres fora desse conjunto. O MCP reproduz
fielmente o que recebe e não consegue recuperar o caractere. Recomendação: responder em UTF-8 com
`Content-Type: application/json; charset=utf-8` (novo requisito C8 em `09-requisitos-para-o-addon.md`).

Pendente para fechar a Fase 0: execução em Dev, MCP Inspector e CODEOWNERS.

## Fechamento da Fase 0 — aceite somente com Quality (2026-12-17)

Decisão: o Dev está fora do ar; o **Quality é o ambiente de aceite** da Fase 0. A execução em Dev
fica como pendência não bloqueante (`node scripts/e2e/run.mjs --target dev` quando voltar).

| Critério | Estado |
|---|---|
| Tool `sankhya_product_get` funcionando contra Sankhya real | **Atendido (Quality)**: 26/26, 12 produtos reais idênticos ao add-on |
| MCP Inspector oficial | **Atendido no protocolo**: `inspector --cli … --transport http` listou a tool (com `inputSchema`/`outputSchema`) e executou `tools/call` com resultado estruturado. Executado contra ERP simulado; contra o Quality real vale a repetição manual na rede Ayko |
| Allowlist `*.Get`, filtro obrigatório, sem escrita, logs sem segredo | **Atendido** (testes + evidência Quality) |
| Dev | **Pendente** (ambiente indisponível) |
| CODEOWNERS com handle real | **Pendente** (precisa do nome do time/usuário no GitHub) |
| Tracing OpenTelemetry | **Adiado** para a Fase 1 (junto com métricas) |

Próximo: Fase 1 (OAuth 2.1 Resource Server, escopos, framework de projeção/mascaramento/cache e as
8 tools da Onda 1). Pré-requisitos externos: app registration no IdP e usuário técnico somente
leitura no Sankhya.
