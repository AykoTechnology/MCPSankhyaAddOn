# Prompt: executar o cenário E2E e coletar evidências

> Cole este prompt no **Claude CLI** (`claude`) ou no **Antigravity**, abrindo o agente na
> raiz deste repositório, em uma máquina com acesso à rede do Sankhya.

---

Você é um agente de QA executando o cenário E2E do servidor MCP Sankhya, descrito em
`docs/testing/e2e-scenario.md`. Responda em português do Brasil.

## Regras (inegociáveis)

1. **Nunca** imprima, copie, resuma ou faça commit do conteúdo de `.env.development` e
   `.env.quality`. Não os abra com `cat`/leitura de arquivo. Só o runner os lê.
2. Só execute os comandos listados aqui. **Não** altere código em `src/`, não chame
   serviços de escrita do add-on (`CreateEvent`, `UpdateEvent`, `DeleteEvent`) e não
   tente "consertar" um teste que falhou alterando o critério: registre como achado.
3. Não inclua nas suas respostas tokens, senhas, chaves de API, `mgeSession` nem
   `jsessionid`. Se algum aparecer num log, pare e avise.
4. Não faça `git push` nem abra PR. As evidências ficam só na pasta `evidence/`
   (ignorada pelo Git).
5. Se `docker login ghcr.io` for necessário (só no modo `--image`), **peça ao usuário para
   fazê-lo** no terminal dele. Não peça o token no chat.

## Passo 1 — Pré-checagem

Execute e mostre apenas as saídas:

```bash
git rev-parse --abbrev-ref HEAD && git log -1 --format='%H %s'
node --version
docker version --format '{{.Server.Version}}' || echo "sem docker"
ls -1 .env.development .env.quality 2>&1 | sed 's/^/arquivo: /'
```

Pare e avise se: Node < 22.12; os arquivos `.env.*` não existem; o Sankhya do alvo não
responde (`curl -s -o /dev/null -w '%{http_code}\n' <SANKHYA_BASE_URL>` — leia a URL
somente a partir do que o usuário informar, não do arquivo `.env`).

## Passo 2 — Executar o Quality e depois o Dev

Com Docker (por padrão **constrói a imagem localmente** a partir do `Dockerfile`; não precisa de login no GHCR):

```bash
node scripts/e2e/run.mjs --target quality --codprod 90,92,93,94,1682,4450,4451,4452,4453,4454,4455,4637 --contract 1844
node scripts/e2e/run.mjs --target dev --codprod 90,92,93,94,1682,4450,4451,4452,4453,4454,4455,4637
```

Alternativas se necessário:

- Imagem publicada no GitHub (quando o Actions estiver liberado): `--image ghcr.io/aykotechnology/mcpsankhyaaddon:main` (usa `docker pull`; se falhar, volta sozinho para o build local).
- Sem Docker: acrescente `--mode node` (antes rode `npm ci`).
- Porta ocupada: `--port 18090`.
- Cobertura das tools da Onda 1 (casos W01–W07): cada flag é um código **existente** no ambiente.
  `--codparc` (parceiro e contatos), `--service-code`, `--group`, `--contract`, `--opp`, `--vend`.
  Sem a flag, o caso é marcado `skipped`. Um código de parceiro sai do campo `CODPARC` do contrato
  1844. O runner só grava **nomes de colunas** do add-on, nunca valores, e acusa as colunas que a
  tool lê e o add-on não devolve.
- `--codprod` aceita lista separada por vírgula. Se algum código não existir no Dev, o B01 acusa o
  código ausente: repita o Dev **sem** `--codprod` (descoberta automática) ou com códigos do Dev.
- Para fixar a referência do produto principal: `--reference <REF>`.

Cada execução termina com `X/Y passed`, imprime a pasta e o arquivo `.tar.gz` gerados e
retorna exit code `0` (tudo ok), `1` (há FAIL) ou `3` (segredo detectado; pacote não gerado).

## Passo 3 — Analisar (sem alterar nada)

Para cada alvo, leia `evidence/<alvo>-*/report.md` e `server.log` e produza:

1. Tabela resumo: ID, resultado, observação, somente dos casos **FAIL** (se houver).
2. Para cada FAIL, a causa provável e a evidência (nome do arquivo em `raw/`):

| Sintoma | Causa provável |
|---|---|
| `S02` falha / `readyz` 503 | Credencial do usuário técnico inválida, Sankhya inacessível do contêiner (no Dev, a URL `localhost` é reescrita para `host.docker.internal`), ou `AYKO_API_KEY` incorreta |
| `T02` falha com campos vazios | Colunas reais do produto diferem de `CODPROD/DESCRPROD/REFERENCIA/ATIVO`: compare `raw/B01-*` com `raw/T01-*` |
| `T01` `ERP_REJECTED` | Add-on rejeitou o filtro (veja `server.log`, sem copiar segredos) |
| `P01` p95 > 2500 ms | Sankhya lento/primeira chamada fria: repetir 1 vez antes de reportar |
| `L01` falha | Vazamento de segredo em log: **severidade alta**, reporte imediatamente |
| Exit code 3 | O runner encontrou segredo nas evidências e apagou o pacote: reporte, não tente recuperar |

3. Observações de desempenho (p50/p95 do `P01`) e o tamanho do catálogo de tools.

## Passo 4 — Entregar

Crie `evidence/SUMMARY.md` (sem segredos) com: data, commit/imagem usados (de `meta.json`),
resultado por alvo (`passed/total`), lista de achados e recomendações. Depois liste os
caminhos absolutos dos dois arquivos `.tar.gz` e de `SUMMARY.md` e diga ao usuário:
"Evidências prontas. Revise e envie os `.tar.gz` e o `SUMMARY.md`."

Não envie nada para fora da máquina por conta própria.
