# ADR-0006 — Tokens pessoais emitidos pelo MCP, vinculados ao usuário do Entra ID

**Status:** Aceita (decisão do produto, 2026-12-17) · Substitui parcialmente o ADR-0004

## Contexto
O segundo cérebro e outros clientes precisam de uma credencial **por usuário**, herdando a
identidade do Entra ID (conta ativa, grupos), e o acesso a tools e campos será definido por uma
UI de gestão (ADR-0008). O ADR-0004 previa tokens do próprio IdP validados como JWT.

## Decisão
- O **MCP emite os tokens**; cada token pertence a um usuário do Entra (`tid` + `oid`).
- Token **opaco** (`mcp_` + 256 bits aleatórios), guardado só como **SHA-256** em PostgreSQL;
  exibido uma única vez. Tem rótulo, validade (padrão 30 dias, máximo 90), revogação e `last_used_at`.
- A emissão exige login no Entra na UI (Fase 1B). Na Fase 1A (sem UI) os tokens são criados por
  CLI administrativo e, em desenvolvimento, por um token de bootstrap.
- O acesso efetivo = perfis do usuário (atribuição direta + grupos do Entra) **no momento da
  chamada**: mudar o perfil vale para tokens já emitidos. Nenhum escopo é gravado no token.
- **Herança do Entra:** um job de sincronização (Microsoft Graph) atualiza `accountEnabled` e
  grupos; usuário desativado ou removido tem os tokens recusados. Latência máxima de revogação =
  intervalo da sincronização (padrão 5 min) + cache de verificação (15 s).
- O token é aceito **somente** neste servidor; nunca é repassado ao Sankhya (sem *passthrough*).

## Consequências
- (+) Revogação imediata e individual, sem depender de OAuth nos clientes (basta `Authorization: Bearer`).
- (−) O MCP passa a ser um sistema de credenciais a proteger (hash, rotação, vazamento) e deixa de
  seguir o fluxo OAuth de descoberta da especificação MCP; clientes configuram o token manualmente.
- Mitigações: prefixo `mcp_` (detectável por *secret scanning*), validade curta, revogação em massa
  por usuário, alerta de uso anômalo, auditoria de emissão e uso.
- Registro dinâmico OAuth e tokens do Entra diretamente no MCP ficam fora do escopo; podem ser
  adicionados depois sem mudar o modelo de perfis.
