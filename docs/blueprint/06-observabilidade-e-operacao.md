# 06 – Observabilidade e operação

## Três sinais + auditoria

| Sinal | Ferramenta | Conteúdo |
|---|---|---|
| **Traces** | OpenTelemetry → OTLP | Span `mcp.tools/call` → `authz` → `cache` → `sankhya.call` (com `serviceName`, status, duração) → `postprocess`. Propagar `traceparent` ao Sankhya quando suportado |
| **Métricas** | OpenTelemetry (convenções semânticas `mcp.*` e `http.*`) | Chamadas por tool/status, latência (histograma), *cache hit ratio*, estado do breaker, ocupação do bulkhead, renovações de sessão, registros e bytes devolvidos, rejeições por limite |
| **Logs** | `pino` JSON | Nível `info` operacional; `debug` só em Dev. *Redact* de `authorization`, `x-api-key`, `mgeSession`, `jsessionid`, `documento`, `cpf`, `email`, `telefone` |
| **Auditoria** | Stream separado, imutável (append-only, retenção 12 meses ou conforme política) | `ts`, `sub`, `client_id`, `tool`, `escopos`, `hash(filtros)`, `registros`, `bytes`, `truncado`, `cache_hit`, `resultado`, `latencia_ms`, `trace_id` |

O hash de filtros usa HMAC-SHA-256 com chave do cofre: permite investigar "quem
consultou o CPF X" (recalculando o HMAC) sem armazenar o CPF.

## Alertas

| Alerta | Condição | Ação |
|---|---|---|
| ERP degradado | Breaker aberto > 2 min ou p95 Sankhya > 5 s por 10 min | Acionar plantão ERP |
| Falha de login técnico | 3 falhas seguidas de `MobileLoginSP.login` | Verificar usuário/senha/rotação |
| `NAO_AUTORIZADO` do add-on | Qualquer ocorrência após renovação | Verificar `x-api-key` / parâmetro `AYKO_API_KEY` |
| Volume anômalo | Usuário acima de 3× sua média ou do orçamento diário | Segurança da informação |
| Pessoas | Qualquer uso fora do horário comercial ou > limite/h | Encarregado de dados |
| Erros de autorização | Pico de 401/403 | Possível token mal configurado ou abuso |

## Endpoints operacionais

- `GET /healthz` — *liveness* (processo vivo).
- `GET /readyz` — *readiness*: consegue obter sessão no Sankhya (login). Não confere o banco nem
  o circuito, e não expõe detalhes. Um `readyz` com *smoke* por domínio continua pendente.
- Ambos fora do caminho `/mcp` e sem dados sensíveis; métricas via OTLP (não expor
  `/metrics` público).

## Deploy

- **Pipeline** (`.github/workflows/image.yml`; o `azure-pipelines.yml` é só verificação reserva):
  verificação → build das duas imagens → varredura (Trivy) → publicação só de `main`/`v*` →
  SBOM → assinatura por digest (cosign sem chave) → repasse dos digests. Não aplica nada no cluster
  (ADR-0009; `docs/runbooks/07-deploy-e-migracoes.md`). SAST e varredura de segredos ainda não existem.
- Estratégia: *rolling* com `readyz`; *rollback* = reimplantar o digest anterior (imagens
  imutáveis, sem `latest`); migrações são um Job separado antes de cada release.
- Configuração por ambiente via ConfigMap e Secrets nativos do Kubernetes; a política de tools vive
  no PostgreSQL e é editada pela UI de gestão, com histórico e aprovação de segunda pessoa.
- Compatibilidade com o add-on: o MCP registra no *startup* a versão mínima do
  add-on esperada e roda um *smoke* `Get` por domínio habilitado em `readyz`
  estendido (pós-deploy).

## Runbooks

Escritos na Fase 1A, em [`docs/runbooks/`](../runbooks/README.md):

1. Sankhya fora do ar / breaker aberto.
2. Rotação da `x-api-key` e da senha do usuário técnico.
3. Revogação de acesso (token ou usuário; a verificação de token tem cache de até 15 s).
4. Desligar uma tool (kill switch `MCP_DISABLED_TOOLS`, com reinício; sem feature flag em tempo real).
5. Incidente de dados pessoais (LGPD art. 48): coleta de auditoria por `actor`/período.
6. Atualização do catálogo após nova versão do add-on.

## Como ficou implementado na Fase 1A

- **Traces** (OpenTelemetry → OTLP/HTTP, ligado só com `OTEL_EXPORTER_OTLP_ENDPOINT`): spans
  `mcp.tool.call` e `sankhya.get`. Atributos: ferramenta, resultado, código de erro, registros,
  bytes, acerto de cache, serviço e id pseudônimo do usuário. **Nunca** filtros, conteúdo de
  registros, tokens ou texto livre (há teste que verifica isso).
- **Métricas:** `mcp.tool.calls`, `mcp.tool.duration`, `mcp.tool.records`, `mcp.tool.bytes`,
  `mcp.cache.requests` (hit/miss), `sankhya.request.duration`, `mcp.auth.failures` (por motivo) e os
  gauges `sankhya.circuit.state` (0 fechado, 1 meio-aberto, 2 aberto) e `mcp.cache.entries`. Não há
  `/metrics` público.
- **Auditoria como stream próprio:** com `AUDIT_LOG_FILE` o servidor grava JSON por linha
  (append-only, modo 0600) com `ts`, `actor`, `tool`, `filtersHash`, `records`, `bytes`, `truncated`,
  `cacheHit`, `outcome`, `errorCode`, `latencyMs` e `traceId`. Sem o arquivo, cai no log da aplicação.
  Rotação, retenção e imutabilidade ficam com a plataforma.
- **O HMAC cobre só os filtros identificadores** (`codParc`, `document`, `numContrato`...), e não as
  opções da chamada (`includeContacts` etc.). Assim "quem consultou o CPF X" se responde recalculando
  o HMAC de `{"document":"X"}`, qualquer que fosse o resto da chamada.
- **Destino da auditoria:** `AUDIT_LOG_FILE=stdout` grava uma linha JSON por chamada no stdout, marcada
  com `"stream":"audit"`, para o pipeline de logs do cluster enviar a um armazenamento write-once (no
  Kubernetes a raiz é somente leitura, então não há arquivo). Retenção e imutabilidade são da
  plataforma; o filtro do pipeline é `stream == "audit"`. O arquivo continua suportado.
- **Alertas como código:** `deploy/observability/alerts.yaml` (formato Prometheus). Cobrem circuito
  aberto, ERP lento, recusas do ERP/add-on (inclui login recusado), taxa de erro, pico de falhas de
  autenticação, estouro de limites, ausência de réplicas e telemetria muda. Os alertas por usuário e
  por horário (volume anômalo, uso fora do expediente) **não** existem como métrica, de propósito: as
  métricas não carregam identidade. Respondem-se pela trilha de auditoria, que registra o `actor`.
- **Pendente:** `readyz` estendido com smoke por domínio.
