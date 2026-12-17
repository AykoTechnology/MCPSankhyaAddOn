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
- `GET /readyz` — *readiness*: JWKS carregado, segredos lidos, sessão Sankhya
  obtida (ou breaker fechado). Não expõe detalhes.
- Ambos fora do caminho `/mcp` e sem dados sensíveis; métricas via OTLP (não expor
  `/metrics` público).

## Deploy

- **Pipeline** (Azure DevOps, alinhado ao add-on): `lint → typecheck → testes →
  testes de contrato → evals (amostra) → SAST/SCA/segredos → build da imagem → SBOM
  + assinatura → deploy dev → smoke → aprovação → uat → aprovação → prd`.
- Branches: `dev`, `uat`, `main` → ambientes `Dev`, `Uat`, `Prd` (mesma convenção do
  add-on).
- Estratégia: *rolling* com `readyz`; *rollback* = reimplantar a imagem anterior
  (imagens imutáveis, tag por *digest*).
- Configuração por ambiente via variáveis + Key Vault; política de tools versionada
  no repositório (mudança de política = PR revisado).
- Compatibilidade com o add-on: o MCP registra no *startup* a versão mínima do
  add-on esperada e roda um *smoke* `Get` por domínio habilitado em `readyz`
  estendido (pós-deploy).

## Runbooks (a escrever na Fase 1)

1. Sankhya fora do ar / breaker aberto.
2. Rotação da `x-api-key` e da senha do usuário técnico.
3. Revogação de acesso de um cliente MCP (desabilitar `client_id` no IdP + *denylist*
   local imediata).
4. Desligar um domínio de tools (*feature flag*).
5. Incidente de dados pessoais (LGPD art. 48): coleta de auditoria por `sub`/período.
6. Atualização do catálogo após nova versão do add-on.
