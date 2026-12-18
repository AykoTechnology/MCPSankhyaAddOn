# 05 – Resiliência e consumo

> **Estado em 2026-12-18:** os valores abaixo são o desenho. O que está implementado e configurável
> (`config/.env.example`): timeout de conexão 2 s e total 8 s; bulkhead global de 8 chamadas
> (`SANKHYA_MAX_CONCURRENCY`); **4** chamadas simultâneas por usuário (`MCP_MAX_CONCURRENT_PER_USER`);
> **60 chamadas/min e 5.000/dia por usuário** (`MCP_RATE_LIMIT_PER_MINUTE`, `MCP_DAILY_CALL_LIMIT`);
> circuit breaker que abre com **5 falhas consecutivas** de infraestrutura e testa de novo após 30 s;
> cooldown de 60 s depois de um login recusado (`SANKHYA_LOGIN_COOLDOWN_MS`); cache com *single-flight*
> e TTL por tool (produto, serviço e grupo 600 s; vendedor 300 s; parceiro 120 s; contato, contrato e
> oportunidade 60 s). **Não existem** limite por cliente, orçamento de registros/MB por dia nem limite
> por hora para tools de pessoas (a Onda 3 não foi construída), e não há Redis: os contadores e o
> cache são **por réplica**, então com N réplicas o limite efetivo é N vezes maior. Desligar uma tool é
> `MCP_DISABLED_TOOLS` com reinício (runbook 04), não uma *feature flag* em tempo real.

Dois "clientes" precisam ser protegidos: o **ERP** (WildFly + banco de produção,
compartilhado com operação real) e a **janela de contexto do LLM** (cada token
devolvido custa dinheiro, latência e qualidade de resposta).

## Proteção do Sankhya

| Mecanismo | Valor inicial | Observação |
|---|---|---|
| Timeout de conexão | 2 s | |
| Timeout total por chamada | 8 s | Abaixo do timeout do cliente MCP |
| Retry | 1 tentativa, *backoff* exponencial com *jitter* (200–600 ms) | Só para erros de rede/5xx/timeout; `Get` é idempotente |
| Bulkhead global | 8 chamadas simultâneas por réplica | Ajustar com o time do ERP; fila de espera curta (≤ 2 s) |
| Bulkhead por usuário | 2 simultâneas | Evita que um agente em loop monopolize |
| Circuit breaker | Abre com ≥ 50% de falhas em 20 chamadas / 30 s; meio-aberto após 30 s | Responde `ERP_UNAVAILABLE` imediatamente quando aberto |
| Keep-alive | Pool `undici` com até 16 conexões | Reduz *handshake* TLS |
| Janela de manutenção | *Feature flag* que desliga tools por domínio | Sem *deploy* |

Os valores devem ser validados em teste de carga em UAT (ver [07](07-qualidade-e-testes.md)).

## Rate limit e orçamento

| Limite | Padrão | Ao exceder |
|---|---|---|
| Por usuário (`sub`) | 60 chamadas/min, *token bucket* | `RATE_LIMITED` + `retryAfterSeconds` |
| Por cliente (`client_id`) | 600 chamadas/min | idem |
| Orçamento diário por usuário | 2.000 registros devolvidos / 20 MB | Bloqueio + alerta de segurança |
| Tools de pessoas | 20 chamadas/h por usuário | Alerta ao encarregado de dados |

Com mais de uma réplica, contadores em Redis (algoritmo *sliding window* ou GCRA).

## Cache

- Somente leitura de dados de **baixa volatilidade**: produto, serviço, grupo
  empresarial (até 10 min); parceiro/contrato/oportunidade (1–2 min).
- **Nunca** cachear tools de pessoas, acessos e eventos de integração.
- Chave: `tool + filtros normalizados + perfil de dados` (o resultado já projetado e
  mascarado). Assim, um perfil mais amplo nunca serve dados a um perfil mais restrito.
- Coalescência de requisições idênticas simultâneas (*single-flight*).
- Em memória (LRU com teto de bytes) no MVP; Redis com criptografia em trânsito e
  TTL quando houver réplicas. Sem persistência em disco.

## Economia de tokens (consumo pelo LLM)

1. **Projeção**: cada tool devolve 8–15 campos úteis por padrão, não as ~100 colunas
   de um `DynamicVO` (ex.: `TGFPAR`). Parâmetro `detalhe: "resumo" | "completo"`
   onde fizer sentido; `completo` continua limitado pela *allowlist*.
2. **Normalização**: nomes legíveis (`nome` em vez de `NOMEPARC`), booleanos em vez
   de `S/N`, datas ISO 8601, valores numéricos como número; remover `null`.
3. **Truncamento explícito**: `maxRecords` por tool e 25 kB por resposta; quando
   cortar, `truncado: true` e uma dica ("refine pelo código").
4. **Descrições enxutas**: o catálogo inteiro deve caber em ~3 mil tokens. Medir em CI
   e falhar se crescer > 20% sem justificativa.
5. **Filtrar `tools/list` por escopo**: o modelo vê apenas o que pode usar.
6. **Resumo determinístico em `content`**: 1–3 linhas geradas por *template*.
7. **Tools compostas** só quando economizarem *round-trips* comprovadamente.

## Metas de desempenho (SLO iniciais)

| Indicador | Meta |
|---|---|
| Disponibilidade do MCP (excluindo indisponibilidade do ERP) | 99,5% mensal |
| Latência p95 por tool (cache *miss*, ERP saudável) | ≤ 2,5 s |
| Latência p95 com cache *hit* | ≤ 150 ms |
| Overhead do MCP sobre a chamada Sankhya (p95) | ≤ 100 ms |
| Taxa de erro de tool por falha do MCP | < 0,5% |
| Tamanho médio de resposta | ≤ 6 kB |
