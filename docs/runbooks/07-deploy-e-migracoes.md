# Runbook 07 — Deploy, migrações e retorno

Duas imagens do mesmo commit: `mcp-sankhya` (plano de dados) e `mcp-sankhya-admin` (UI e CLI).

## Ordem de um deploy
1. **Migrar** com a imagem `admin` e a conta de banco com DDL:
   `node dist/cli/admin.js migrate` (no Kubernetes: `kubectl create -k deploy/k8s/migrate`, ver `deploy/k8s/README.md`) (comando do contêiner: `dist/cli/admin.js migrate`).
   As migrações são só de acréscimo, então em geral a versão anterior do `/mcp` segue funcionando com o esquema novo; confira o texto da migração antes (uma coluna `not null` sem valor padrão, por exemplo, quebraria a versão anterior).
2. **Subir o `/mcp`** (`MCP_AUTO_MIGRATE=false`). Se faltar migração ele não sobe e diz quais faltam.
3. **Subir a UI.** Ela também confere as migrações antes de ouvir.
4. Conferir `/readyz` do `/mcp` e `/healthz` da UI.

## Com o chart Helm (`deploy/helm/mcp-sankhya`)
O fluxo acima vira a ordem dos hooks do Helm; quem dispara é `.github/workflows/deploy.yml` (`deploy/arc/README.md`).
- **Ordem:** `pre-upgrade`: `db-provision` (peso 0) e `release` (peso 10) rodam **antes** de os Deployments novos
  subirem. **Primeira instalação:** `post-install`: os recursos sobem primeiro e os hooks depois, então a instalação
  **não usa `--wait`**; os pods reiniciam algumas vezes (`MCP_AUTO_MIGRATE=false`) até os papéis e o esquema existirem.
  Confira com `kubectl -n mcp-sankhya rollout status deploy/mcp-sankhya deploy/mcp-sankhya-admin`.
- **Job que falhou** fica no namespace: `kubectl -n mcp-sankhya logs job/mcp-sankhya-release` (ou `-db-provision`).
  O próximo `helm upgrade` o recria (`before-hook-creation`).
- **Voltar atrás:** `helm rollback mcp-sankhya <revisão> -n mcp-sankhya` volta os Deployments e as ConfigMaps, **não** o
  esquema. Os Secrets do banco não voltam (têm `resource-policy: keep` e são preservados).
- **Digests:** o workflow recebe os dois digests como *inputs* e confere a assinatura de ambos antes de tocar o cluster.

## Release: por digest e com a assinatura conferida
A pipeline (`.github/workflows/image.yml`) publica `mcp` e `admin` por digest, assinados com cosign
(sem chave), e entrega os manifests com os digests já preenchidos (`scripts/release/set-digests.mjs`).
Antes de aplicar, confira a assinatura de cada imagem:

```bash
cosign verify ghcr.io/aykotechnology/mcpsankhyaaddon/mcp@sha256:<digest> \
  --certificate-identity-regexp '^https://github.com/AykoTechnology/MCPSankhyaAddOn/' \
  --certificate-oidc-issuer https://token.actions.githubusercontent.com
```

Implante sempre por digest. Não use tag nem um digest copiado de outra fonte. A promoção para produção
exige a aprovação do *environment* `production` no GitHub.

## Banco: papéis e privilégios
O Job de migração roda `release` (migra e aplica os privilégios de cada processo) com o login `mcp_migrator`. Os papéis são criados uma vez por um DBA com `db-provision`, e as senhas são rotacionadas rodando-o de novo; veja `deploy/db/README.md`. Uma tabela nova sem entrada em `ACCESS` (`src/db/access.ts`) faz o `release` falhar de propósito: acrescente a decisão antes de implantar.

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
