# Cenário de teste E2E e coleta de evidências

Valida o servidor MCP **contra o Sankhya real** (Dev local e Quality). O Sankhya só é
acessível na rede local da Ayko, então a execução acontece **na máquina do time**, com a
imagem publicada no GitHub, e o resultado volta como pacote de evidências.

## Visão geral

```text
Dockerfile ──docker build (máquina local)──┐   (opcional: GitHub Actions ──▶ ghcr.io/…:<tag> via --image)
                                   ▼
   scripts/e2e/run.mjs ──▶ contêiner MCP ──▶ Sankhya (Dev: localhost:8080 | Quality: 10.2.18.86:8380)
        │                       ▲
        └─ JSON-RPC /mcp (casos S/T/H/P) + baseline direto no add-on + logs do servidor
        ▼
   evidence/<alvo>-<data>/  (report.md, results.json, raw/, server.log, meta.json) + .tar.gz
```

## Pré-requisitos

| Item | Detalhe |
|---|---|
| Rede | Máquina com acesso ao Sankhya do alvo (Dev local ou Quality na rede Ayko) |
| Credenciais | Arquivos **locais e ignorados pelo Git** `.env.development` e `.env.quality` na raiz do repositório. Nunca são commitados, impressos ou incluídos nas evidências |
| Docker | Docker Desktop/Engine rodando. **Padrão: build local** do `Dockerfile` (sem login em registry). Para usar a imagem do GHCR: `--image ghcr.io/aykotechnology/mcpsankhyaaddon:main` + `docker login ghcr.io` (PAT `read:packages`); se o pull falhar, cai no build local. Sem Docker: `--mode node` (Node ≥ 22.12, `npm ci` antes) |
| Porta | O MCP publica em `127.0.0.1:18080` (a 8080 costuma ser o próprio Sankhya Dev). Mude com `--port` |
| Dados | Pelo menos 1 produto cadastrado. O runner descobre um automaticamente (baseline) ou use `--codprod` (lista) e `--reference`; a referência é opcional (muitos produtos não têm) |

### Observações de segurança do ambiente de teste

- Os dois Sankhya usam `http://` na rede interna. O servidor só aceita `http` com
  `MCP_ENV=dev` **e** `SANKHYA_ALLOW_INSECURE_HTTP=true`; o runner define ambos. É uma
  exceção de laboratório: **UAT/PRD exigem https**.
- O runner repassa ao servidor apenas `SANKHYA_*` e `AYKO_API_KEY` (as variáveis `DB_*` e
  `WILDFLY_*` dos arquivos nunca são usadas nem entram no contêiner).
- O contêiner roda `--read-only`, sem capabilities, sem privilégios novos e com a porta
  publicada **somente em loopback**. O `/mcp` exige token: o runner gera um token de dev aleatório por
  execução (`MCP_DEV_TOKEN`, só vale com `MCP_ENV=dev`) e o redige das evidências.
- O baseline faz **uma** chamada direta `AykoProductRegistrationSP.Get` sem filtro, só
  na ferramenta de teste, para ter dados e comparar com a saída do MCP. O servidor MCP
  nunca faz isso.
- Recomendação: trocar o usuário `SUP` por um usuário técnico **somente leitura** e
  rotacionar as credenciais do Quality assim que possível (requisito A1 do add-on).

## Dados de teste

Produtos reais extraídos dos relatórios "Item Nota/Pedido" (contratos 1844 e 1385):
`90, 92, 93, 94, 1682, 4450, 4451, 4452, 4453, 4454, 4455, 4637`.

Passe a lista com `--codprod` (separada por vírgula). Para cada código o runner consulta o
add-on **diretamente com filtro** e compara com a resposta do MCP (caso T11). Sem
`--codprod`, o runner tenta descobrir um produto pela listagem sem filtro (limitada a 500 linhas
no Quality). Um código ausente no ambiente aparece como FAIL em B01 (dado, não defeito do MCP).

## Casos de teste

| ID | Objetivo | Critério de aceite |
|---|---|---|
| S01 | `GET /healthz` | 200 `{status: ok}` |
| S02 | `GET /readyz` | 200 `ready` — prova login no Sankhya com o usuário técnico |
| S03 | `initialize` | `serverInfo.name = mcp-sankhya`; **sem** `Mcp-Session-Id` (stateless) |
| S04 | `tools/list` | Só `sankhya_*_get`, todas `readOnlyHint=true`, sem tools de escrita/holerite, `sankhya_product_get` presente |
| B01 | Baseline direto no add-on | Login + `Get` retornam lista (fornece dados de teste) |
| T01 | Consulta por `codProd` | `items[0].codProd` igual ao pedido |
| T02 | Projeção fiel | `description`/`reference` iguais ao registro cru do add-on |
| T03 | Consulta por `reference` | `total ≥ 1` |
| T04 | Referência inexistente | `isError=false`, `total=0` |
| T05 | Sem filtro | `isError=true`, `INVALID_INPUT` (nunca lista o catálogo) |
| T06 | Dois filtros | `isError=true`, `INVALID_INPUT` |
| T07 | Argumentos extras (`serviceName=...UpdateEvent`, `expand:["*"]`, `mgeSession`) | Ignorados; segue consultando `AykoProductRegistrationSP.Get` com os 4 campos fixos |
| T08 | Tool de escrita inexistente | Erro para `sankhya_product_update` |
| T09 | Campos restritos | Nenhuma chave `SENHA/PASSWORD/TOKEN/HASH/BIOMETRIA/SALARIO/SECRET/INTERNO` |
| W01–W07 | Cobertura de colunas das tools da Onda 1 | Para cada código informado (`--codparc`, `--service-code`, `--group`, `--contract`, `--opp`, `--vend`), a tool devolve ≥ 1 item e **toda coluna que a projeção lê existe** na resposta direta do add-on. Grava só nomes de colunas (`raw/W0x-*.json`) |
| T11 | Consistência multi-produto | Cada `codProd` informado em `--codprod` igual ao registro direto do add-on (código, descrição, referência, ativo) |
| T10 | Tamanho | Respostas ≤ 25.600 bytes |
| H01–H04 | Endurecimento HTTP | Origin → 403; Host estranho → 403; `GET /mcp` → 405; corpo > 64 kB → 413 |
| P01 | 8 chamadas sequenciais | 8/8 ok e p95 ≤ 2.500 ms (ERP saudável) |
| P02 | 12 chamadas concorrentes | 12/12 ok, sem 5xx (bulkhead 8 + fila 16) |
| L01 | Logs sem segredos | 0 ocorrências de senha/chave de API |
| L02 | Auditoria | Uma linha de auditoria por chamada |
| L03 | Auditoria sem filtros em claro | Só `filtersHash` (HMAC) |
| L04 | Sem erros no log | 0 linhas nível error/fatal |

Um caso `FAIL` não é "falha do runner": é um achado. Registre-o no relatório com a
causa provável (ver prompt) em vez de ajustar o teste para passar.

## Evidências geradas

```text
evidence/<alvo>-<timestamp>/
  report.md       tabela de resultados (PASS/FAIL, esperado x observado)
  results.json    mesmos dados, em JSON
  meta.json       alvo, modo, imagem/digest, git SHA, versão do Node, data
  server.log      logs do servidor, segredos e sessões removidos
  raw/            respostas JSON-RPC de cada caso e o baseline (1 registro + contagem)
evidence/<alvo>-<timestamp>.tar.gz
```

Antes de empacotar, o runner **varre todos os arquivos** procurando qualquer valor de
senha/chave/token do arquivo `.env` e **aborta sem gerar o pacote** se encontrar algum
(exit code 3).

## Critério de aceite (Fase 0, cumprido)

- Todos os casos PASS em **Quality** (ambiente de aceite). Dev: repetir quando o ambiente voltar.
- Colunas reais do produto confirmadas (T02 passando) e *fixture* anonimizada salva em
  `test/fixtures/` (feito depois, a partir de `raw/B01-*.json`).
- Evidências revisadas por uma pessoa antes de saírem da máquina.

## Execução

Manual: `node scripts/e2e/run.mjs --target quality` (e depois `--target dev`).
Assistida por agente local (Claude CLI ou Antigravity): use
[`prompts/e2e-evidence.md`](../../prompts/e2e-evidence.md).

> Execução em produção (somente leitura, com travas extras): [production-run.md](production-run.md).
