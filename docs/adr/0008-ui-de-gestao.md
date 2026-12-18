# ADR-0008 — UI de gestão de perfis e tokens

**Status:** Aceita, entrega na Fase 1B (2026-12-17)

## Decisão
- Aplicação **separada** do plano de dados (`/mcp`): outro processo/porta, sem exposição pública
  junto com o MCP, login via **Entra ID (OIDC + PKCE)** com MFA por Conditional Access.
- Papéis (grupos do Entra): `mcp-admin` (perfis, atribuições, revogação) e `mcp-user`
  (gerar e revogar **os próprios** tokens).
- Funções: catálogo de tools e colunas; editor de perfis (tool, campos, máscaras, limites);
  atribuição a usuários/grupos; **acesso efetivo** de um usuário (pré-visualização); tokens;
  histórico com antes/depois; reversão.
- Salvaguardas: aprovação de uma segunda pessoa para perfis que liberam dados de pessoas ou preços;
  desmascarar exige justificativa e base legal; CSRF/same-site, cabeçalhos de segurança, limite de taxa;
  a UI nunca exibe segredos nem o token após a criação.
- Fase 1A entrega o núcleo sem UI (CLI administrativo e *seed*); a UI de leitura de uso e
  os painéis de métricas usam Grafana/Application Insights (OpenTelemetry).
