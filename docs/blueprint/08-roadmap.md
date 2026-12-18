# 08 – Roadmap

> **Situação em 2026-12-18:** Fase 0 concluída (Quality e produção); Fase 1A e 1B na `main`
> (falta validar o login real do Entra, rodar as evals com um modelo e o teste de carga); Fase 2 em
> andamento (imagens, Kubernetes, pipeline, Secrets, alertas e papéis de banco prontos, mas **nunca
> implantados**; Onda 2 e pentest não iniciados). Fases 3 e 4 não iniciadas. Detalhes e pendências em
> [10](10-fase-0-status.md), [11](11-fase-1a-status.md), [12](12-fase-1b-status.md) e
> [13](13-fase-2-status.md).

Estimativas para 1 pessoa desenvolvedora dedicada + apoio pontual do time do add-on e
de segurança. Cada fase termina com critérios de aceite verificáveis.

## Fase 0 — Fundação (1–2 semanas)

- Repositório: TypeScript strict, lint, Vitest, CI com SAST/SCA/segredos, Renovate,
  CODEOWNERS, *Conventional Commits*.
- Esqueleto MCP Streamable HTTP *stateless* + stdio; `healthz`/`readyz`.
- `sankhya/client.ts` + `session-manager.ts` contra Dev, com *allowlist* e testes
  de segurança 1–3.
- Telemetria básica (logs com *redact*, traces).
- Pedido ao time do add-on: usuário técnico de leitura em Dev e chave dedicada
  (ver [09](09-requisitos-para-o-addon.md)).

**Aceite** (cumprido em 2026-12-17, validado no Quality; Dev pendente): `sankhya_product_get` funcionando via MCP Inspector, sem auth
de usuário (somente local, `127.0.0.1`).

## Fase 1 — MVP seguro, Onda 1 (2–3 semanas)

> **Estado:** dividida em **1A** (núcleo: tokens do MCP ligados ao Entra, perfis no PostgreSQL, 8
> tools, proteções de uso, sincronização com o Entra, telemetria, runbooks e evals) e **1B** (UI de
> gestão, ADR-0008). A 1A está fechada no repositório; o que falta validar depende de ambiente
> externo (ver [11](11-fase-1a-status.md#estado-da-fase-1a)). Em relação ao texto abaixo, a
> autenticação seguiu a ADR-0006: o MCP emite os tokens, vinculados ao usuário do Entra.

- OAuth 2.1 Resource Server: PRM (RFC 9728), validação JWT, escopos; app
  registration no IdP (Dev/UAT). *(Implementado como tokens do MCP + perfis; PRM e JWT do IdP no
  `/mcp` não foram feitos.)*
- *Framework* `defineTool` com projeção, mascaramento, sanitização, cache, limites.
- Tools da Onda 1 (parceiro, contato, produto, serviço, grupo empresarial, contrato,
  oportunidade, vendedor).
- Resource `sankhya://glossary` e prompt `customer_360`.
- Auditoria, métricas, alertas básicos; runbooks 1–4.
- Evals iniciais (≥ 40 perguntas).

**Aceite**: segundo cérebro em UAT usando as 8 tools com token real; suíte de
segurança verde; p95 ≤ 2,5 s em teste de carga; acerto de tool ≥ 90%.

## Fase 2 — Produção + Onda 2 (2 semanas)

- Deploy PRD em Kubernetes interno com Secrets nativos, rede privada e imagem assinada (ADR-0009; a
  borda pública/WAF não se aplica: não há exposição pública). Chart Helm, runner ARC e workflow de deploy
  implementados, **nunca aplicados num cluster** ([14](14-plano-helm-arc.md)); falta o backup do PostgreSQL.
- Tools `sankhya_invoice_get`, `sankhya_integration_event_get`, compostas
  (`sankhya_customer_overview`, `sankhya_contract_summary`).
- Redis (ou outro armazenamento compartilhado) para rate limit/cache se o limite por réplica deixar de bastar.
- Pentest e checklist de go-live ([03](03-seguranca.md#checklist-de-go-live-de-segurança)).

**Aceite**: go-live em PRD para um grupo piloto; 2 semanas sem incidente de
segurança; acerto de tool ≥ 95%.

## Fase 3 — Pessoas e acessos, Onda 3 (2–3 semanas, condicionada)

- **Pré-requisito**: RIPD/DPIA aprovado, perfis `people`/`access` definidos com RH
  e encarregado de dados.
- Tools de funcionário, hierarquia, liderança, vínculo PJ, usuário, relacionamento.
- Alertas específicos e limites por hora.

**Aceite**: matriz de acesso validada por RH; nenhum dado restrito nos testes;
auditoria revisada pelo encarregado.

## Fase 4 — Evolução (contínua)

Dependente das melhorias no add-on ([09](09-requisitos-para-o-addon.md)):

- Busca por nome/parcial e listagens paginadas (ex.: "contratos do cliente X",
  "notas do mês").
- Filtros por `codParc` em contratos, oportunidades e notas → visão 360 completa.
- Escopo por carteira (vendedor vê apenas seus clientes) com filtro aplicado no ERP.
- *Streaming* de progresso para consultas longas (sessão MCP com estado).
- Avaliar *MCP Apps*/elicitação para confirmar consultas sensíveis com o usuário.

## Riscos principais

| Risco | Prob. | Impacto | Mitigação |
|---|---|---|---|
| Chave `x-api-key` única libera escrita | Alta (hoje) | Alto | Allowlist + usuário técnico sem escrita + chave dedicada no add-on |
| Consultas pesadas afetam o ERP | Média | Alto | Bulkhead, breaker, filtros obrigatórios, teste de carga com o time do ERP |
| Falta de filtros úteis no add-on limita o valor | Alta | Médio | Requisitos priorizados em [09](09-requisitos-para-o-addon.md) |
| Variação de colunas `DynamicVO` entre ambientes | Média | Médio | Testes de contrato por ambiente, normalização tolerante, smoke em `readyz` |
| LGPD em dados de pessoas | Média | Alto | Onda 3 só com RIPD; mascaramento e auditoria reforçada |
| Evolução da especificação MCP | Média | Baixo | SDK oficial, Renovate, testes de protocolo |
