# Architecture Decision Records

Formato: contexto, decisão, consequências. Status: `Aceita` quando já está implementada e vigente; `Proposta` até aprovação do time.

| ADR | Título | Status |
|---|---|---|
| [0001](0001-stack-typescript.md) | Stack TypeScript + SDK MCP oficial | Aceita (implementada) |
| [0002](0002-transporte-streamable-http-stateless.md) | Streamable HTTP *stateless* | Aceita (implementada) |
| [0003](0003-somente-leitura.md) | Servidor estritamente somente leitura | Aceita (implementada) |
| [0004](0004-oauth-resource-server-sem-passthrough.md) | OAuth 2.1 Resource Server, sem repasse de token | Parcialmente substituída pelo 0006 |
| [0005](0005-mcp-mais-restritivo-que-addon.md) | O MCP é mais restritivo que o add-on | Aceita (implementada) |
| [0006](0006-tokens-pessoais-emitidos-pelo-mcp.md) | Tokens pessoais emitidos pelo MCP, vinculados ao Entra ID | Aceita |
| [0007](0007-perfis-e-politica-em-postgresql.md) | Perfis e política em PostgreSQL | Aceita |
| [0008](0008-ui-de-gestao.md) | UI de gestão de perfis e tokens | Aceita |
| [0009](0009-duas-imagens-dois-processos.md) | Duas imagens, dois processos (`/mcp` e UI de gestão) | Aceita |
