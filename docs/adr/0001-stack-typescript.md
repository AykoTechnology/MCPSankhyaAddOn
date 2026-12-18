# ADR-0001 — Stack TypeScript + SDK MCP oficial

**Status:** Aceita (implementada) · **Data:** 2026-12-17

## Contexto
O add-on é Java (Sankhya Add-on Studio), mas o servidor MCP é um processo separado,
sem dependência do runtime Sankhya. A especificação MCP evolui rápido (revisão
vigente `2025-11-25`), e os SDKs oficiais de TypeScript e Python recebem as novidades
primeiro.

## Decisão
TypeScript strict em Node.js 22+ (LTS) com `@modelcontextprotocol/sdk` (1.32.x), Zod 4
para schemas, `undici`, `jose`, `cockatiel`, `pino` e OpenTelemetry.

## Consequências
- (+) Melhor suporte a Streamable HTTP, `outputSchema`, auth e ferramentas (Inspector).
- (+) Um schema Zod gera validação e JSON Schema das tools.
- (−) Segunda linguagem no time; mitigado por escopo pequeno e padrões documentados.
- Alternativas: Java/Spring AI MCP (mesma stack do add-on, SDK menos maduro);
  Python/FastMCP (bom, mas sem vantagem para o time).
