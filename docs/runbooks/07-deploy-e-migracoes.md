# Runbook 07 — Deploy, migrações e retorno

Duas imagens do mesmo commit: `mcp-sankhya` (plano de dados) e `mcp-sankhya-admin` (UI e CLI).

## Ordem de um deploy
1. **Migrar** com a imagem `admin` e a conta de banco com DDL:
   `node dist/cli/admin.js migrate` (no Kubernetes: `kubectl create -k deploy/k8s/migrate`, ver `deploy/k8s/README.md`) (comando do contêiner: `dist/cli/admin.js migrate`).
   As migrações são só de acréscimo, então em geral a versão anterior do `/mcp` segue funcionando com o esquema novo; confira o texto da migração antes (uma coluna `not null` sem valor padrão, por exemplo, quebraria a versão anterior).
2. **Subir o `/mcp`** (`MCP_AUTO_MIGRATE=false`). Se faltar migração ele não sobe e diz quais faltam.
3. **Subir a UI.** Ela também confere as migrações antes de ouvir.
4. Conferir `/readyz` do `/mcp` e `/healthz` da UI.

## Voltar atrás
- Volte as imagens para o digest anterior; o esquema não volta (migrações não se desfazem).
- Nunca edite uma migração aplicada: acrescente outra.

## Conferências rápidas
- Imagem `mcp` sem UI: `docker run --rm --entrypoint /nodejs/bin/node <imagem> -e "require('fs').accessSync('dist/admin/ui')"` deve falhar.
- Usuário do processo: `docker inspect --format '{{.Config.User}}' <imagem>` deve mostrar `65532:65532`.
- Sem segredo na imagem: `docker history --no-trunc <imagem>` não pode mostrar senha, chave ou token.

## Esta versão foi escrita sem poder executar um `docker build`
Os comandos acima não foram rodados num daemon. Rode-os no primeiro build real e corrija este
runbook com o resultado.
