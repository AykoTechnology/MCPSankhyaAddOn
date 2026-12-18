# ADR-0002 — Streamable HTTP stateless

**Status:** Aceita (implementada) · **Data:** 2026-12-17

## Contexto
O segundo cérebro e outros clientes consomem o servidor remotamente. O transporte SSE
legado foi substituído por Streamable HTTP. As tools são consultas curtas e
independentes.

## Decisão
Produção com Streamable HTTP em modo *stateless* (sem `Mcp-Session-Id`), um único
endpoint `POST /mcp`. Transporte stdio apenas para desenvolvimento local.

## Consequências
- (+) Escala horizontal sem *sticky sessions*; sem risco de sequestro de sessão.
- (+) Compatível com gateways/WAF convencionais.
- (−) Sem notificações servidor→cliente nem *streaming* de progresso. Revisitar se
  surgirem consultas longas (Fase 4).
