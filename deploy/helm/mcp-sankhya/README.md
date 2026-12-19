# Chart Helm `mcp-sankhya`

Instala o servidor MCP (dois processos, ADR-0009), o PostgreSQL privado e as regras de rede no
Kubernetes interno. **Nunca foi aplicado num cluster**: foi validado com `helm lint`, `helm template`,
`kubeconform` e `test/unit/helm.test.ts`. Plano, decisões e pendências: [`docs/blueprint/14-plano-helm-arc.md`](../../../docs/blueprint/14-plano-helm-arc.md).

## Relação com `deploy/k8s/` (Kustomize)
Os dois descrevem a mesma coisa. O Kustomize **continua** e não foi apagado: use um **ou** o outro numa
instalação, nunca os dois no mesmo namespace. Só o chart traz o PostgreSQL e os Jobs como hooks. Os testes
comparam o `securityContext`, as sondas e os recursos dos dois Deployments; mudou um, atualize o outro.

## O que ele cria
`mcp-sankhya` e `mcp-sankhya-admin` (Deployment, Service `ClusterIP`, PDB), `mcp-sankhya-postgres`
(StatefulSet, TLS, `pg_hba` só `hostssl`), 4 ServiceAccounts sem token, ConfigMaps, NetworkPolicies
(negar tudo e uma permissão por fluxo), Role de rotação de Secrets (só com `rbac.secretOperators.groups`) e
dois Jobs de hook. **Não cria** Ingress, LoadBalancer, NodePort nem o Namespace.

## Nomes fixos
O release e o namespace têm de ser `mcp-sankhya` (o chart se recusa a renderizar com outro nome): os hosts
permitidos, as NetworkPolicies e as sondas dependem dele. O namespace é criado uma vez por um administrador
com `deploy/arc/namespace.yaml` (Pod Security `restricted`).

## Secrets
| Secret | Quem cria | Chaves |
|---|---|---|
| `mcp-secrets` | **você, à mão** | `SANKHYA_USER`, `SANKHYA_PASSWORD`, `AYKO_API_KEY`, `AUDIT_HMAC_KEY`, opcional `OTEL_EXPORTER_OTLP_HEADERS` (**sem** `DATABASE_URL`) |
| `admin-secrets` | **você, à mão** | `ADMIN_OIDC_CLIENT_ID`, `ADMIN_OIDC_CLIENT_SECRET`, `ADMIN_OIDS` e/ou `ADMIN_GROUP_IDS`, opcional `ENTRA_*` (todas as quatro ou nenhuma) (**sem** `DATABASE_URL`) |
| `mcp-sankhya-db-credentials`, `mcp-db`, `admin-db`, `migrate-db` | o chart (aleatórias, preservadas entre `upgrade`s) | senhas e um `DATABASE_URL` por login (`mcp_app`, `admin_app`, `mcp_migrator`) |
| `mcp-sankhya-postgres-tls`, `mcp-sankhya-postgres-ca` | o chart | certificado do servidor; a CA pública que os pods confiam |

Os Secrets do chart têm `helm.sh/resource-policy: keep` e **sobrevivem a um `helm uninstall`**.

```bash
# Um arquivo .env FORA do repositório, chmod 600, apagado depois. O verificador imprime só nomes de chave.
node scripts/k8s/check-secret-env.mjs --chart mcp /seguro/mcp.env
kubectl -n mcp-sankhya create secret generic mcp-secrets --from-env-file=/seguro/mcp.env --dry-run=client -o yaml | kubectl apply -f -
node scripts/k8s/check-secret-env.mjs --chart admin /seguro/admin.env
kubectl -n mcp-sankhya create secret generic admin-secrets --from-env-file=/seguro/admin.env --dry-run=client -o yaml | kubectl apply -f -
```

## CA interna do ERP (AD CS)
Se o certificado do ERP (ou do proxy reverso na frente dele) vem de uma CA interna, crie à mão um ConfigMap com o certificado
**público** da CA (raiz e intermediárias, em PEM) na chave `ca.crt` e informe o nome em `mcp.erpCa.configMapName`. O chart o
monta em `/etc/erp-ca` e define `SANKHYA_CA_FILE`; o `/mcp` passa a confiar nela **só** na conexão com o ERP, somada às CAs
públicas. Não use `NODE_EXTRA_CA_CERTS` para isso (ele é da CA do PostgreSQL do chart). Um arquivo vazio, com chave privada
ou vencido impede o processo de subir. A UI não recebe esse volume. Veja `docs/testing/test-stage-install.md`. Para gerar o arquivo de valores de uma instalação de teste a partir de variáveis (sem credenciais, fora do repositório), use `node scripts/k8s/render-test-values.mjs <arquivo>`; a sequência está em `docs/testing/test-stage-commands.md`.

## Valores
- `values.yaml`: padrões **sem** dados do ambiente; campos vazios fazem o chart recusar renderizar.
- `values-prd.yaml`: produção, com `REPLACE-*` a preencher por PR revisado. **Sem digest**: o workflow passa os dois com `--set`.
- `ci/values-ci.yaml`: dados falsos e não roteáveis (`.invalid`, `192.0.2.0/24`), só para lint e testes.
- `values.schema.json`: recusa chave desconhecida (um erro de digitação não vira configuração ignorada).
- Segredo nunca vai em `values`: uma chave de `extraConfig` que pareça segredo faz o chart falhar.

Imagens sempre por digest (`sha256:<64 hex>`); tag e `latest` não são aceitos.

## Verificar localmente
```bash
helm lint deploy/helm/mcp-sankhya -f deploy/helm/mcp-sankhya/ci/values-ci.yaml
helm template mcp-sankhya deploy/helm/mcp-sankhya -n mcp-sankhya --kube-version 1.34.0 \
  -f deploy/helm/mcp-sankhya/ci/values-ci.yaml | kubeconform -strict -kubernetes-version 1.34.0 -
npx vitest run test/unit/helm.test.ts   # com helm no PATH (ou HELM_BIN=/caminho/helm)
```
`helm lint` direto reclama do nome e do namespace (usa `test-release`/`default`); é esperado, os testes renderizam
com o nome certo. **A saída de `helm template` traz senhas descartáveis: nunca a aplique.**

## Instalar e atualizar
Pelo workflow `deploy.yml` (veja [`deploy/arc/README.md`](../../arc/README.md)). À mão, com acesso ao cluster:
```bash
helm upgrade --install mcp-sankhya deploy/helm/mcp-sankhya -n mcp-sankhya -f deploy/helm/mcp-sankhya/values-prd.yaml \
  --set mcp.image.digest=sha256:<mcp> --set admin.image.digest=sha256:<admin>
```
- **Primeira instalação: sem `--wait`.** Os hooks `post-install` (`db-provision`, depois `release`) rodam
  **depois** dos recursos; os pods reiniciam algumas vezes até os papéis e o esquema existirem
  (`MCP_AUTO_MIGRATE=false`). Acompanhe com `kubectl -n mcp-sankhya rollout status deploy/mcp-sankhya deploy/mcp-sankhya-admin`.
- **Atualizações:** `--wait --timeout 10m`. Os hooks `pre-upgrade` migram **antes** de os Deployments novos subirem.
- **Job que falhou** fica no namespace para você ler os logs (`kubectl -n mcp-sankhya logs job/mcp-sankhya-release`).

## Banco fora do cluster
`postgresql.enabled=false` + `database.external.*`: o chart não cria o banco nem o `db-provision`, mas o Job `release`
continua migrando. Um DBA cria os papéis (`deploy/db/README.md`) e **você** cria `mcp-db`, `admin-db` e
`migrate-db` (chave `DATABASE_URL`, um login cada, `sslmode=require`).

## Limites conhecidos
- **Sem backup** do PostgreSQL do chart: pendente, sem bloqueio na etapa de testes em produção; bloqueia o uso real (backup cifrado e teste de restauração). Condições em `docs/blueprint/15-checklist-go-live.md`.
- A senha do superusuário `postgres` só vale na criação do volume; trocá-la é manual.
- A saída da UI até o Entra depende de `networkPolicy.admin.graphEgress` (NetworkPolicy filtra por IP).
- `helm uninstall` **não** apaga o volume nem os Secrets do banco (de propósito).
