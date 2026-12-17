# ADR-0004 — OAuth 2.1 Resource Server, sem repasse de token

**Status:** Parcialmente substituída pelo [ADR-0006](0006-tokens-pessoais-emitidos-pelo-mcp.md) (a regra de não repassar token ao Sankhya permanece) · **Data:** 2026-12-17

## Contexto
A especificação MCP define o servidor HTTP como *OAuth Resource Server*, com
Protected Resource Metadata (RFC 9728), *resource indicators* (RFC 8707) e proíbe
*token passthrough*. O Sankhya não entende tokens do IdP corporativo; usa sessão
própria + `x-api-key`.

## Decisão
- IdP corporativo como Authorization Server; tokens com `aud` = identificador do MCP.
- Validação local de JWT (JWKS), autorização por escopos por domínio.
- Acesso ao Sankhya com **credencial técnica** do cofre; o token do usuário termina no
  MCP. A identidade do usuário é preservada na auditoria do MCP.
- Para o segundo cérebro agir em nome do colaborador: *On-Behalf-Of*/RFC 8693.

## Consequências
- (+) Conformidade com a especificação; sem *confused deputy*.
- (−) O ERP não vê o usuário final; a autorização fina fica no MCP até o add-on
  suportar autorização por usuário (requisito A4).
