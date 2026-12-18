# ADR-0003 — Servidor estritamente somente leitura

**Status:** Aceita (implementada) · **Data:** 2026-12-17

## Contexto
O add-on expõe `Get`, `CreateEvent`, `UpdateEvent` e `DeleteEvent` com a mesma
`x-api-key`. Um agente de IA sujeito a *prompt injection* com poder de escrita no ERP
é um risco desproporcional ao objetivo (consulta para o segundo cérebro).

## Decisão
- Apenas services `*.Get` em uma tabela fixa em código (`src/sankhya/services.ts`).
- Nenhuma entrada de tool influencia `serviceName` ou contexto da URL.
- Teste de build falha se aparecer qualquer serviço fora da *allowlist*.
- Usuário técnico Sankhya sem permissões de escrita; chave somente leitura solicitada
  ao add-on.
- Escritas futuras, se aprovadas, serão **outro servidor**, com outra credencial,
  aprovação humana (elicitação) e auditoria própria.

## Consequências
- (+) Superfície de abuso mínima; todas as tools anotadas `readOnlyHint: true`.
- (−) Casos de uso de escrita ficam fora do segundo cérebro por ora.
