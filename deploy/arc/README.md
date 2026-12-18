# Deploy por ARC (GitHub Actions Runner Controller)

O workflow [`deploy.yml`](../../.github/workflows/deploy.yml) roda num *runner* **dentro** do cluster e usa o
ServiceAccount do próprio Pod: nenhuma credencial de cluster vive no GitHub. Ele não constrói nada: consome
os digests que o `image.yml` publicou e assinou. Contexto e riscos: [`docs/blueprint/14-plano-helm-arc.md`](../../docs/blueprint/14-plano-helm-arc.md).

**Nunca foi executado**: faltam o cluster, as imagens publicadas (cobrança do Actions) e o ARC configurado.

## Passos, uma vez (administrador do cluster)
1. **Namespace:** `kubectl apply -f deploy/arc/namespace.yaml` (Pod Security `restricted`). O runner não cria namespaces.
2. **Runner e permissões:** `kubectl apply -f deploy/arc/rbac.yaml` cria o ServiceAccount
   `ayko-ci-mcpsankhyaaddon-deploy-sa` em `arc-runners` e um `Role` **só** no namespace `mcp-sankhya`.
   `test/unit/helm.test.ts` confere que o `Role` cobre todo `kind:` que o chart renderiza.
3. **Versão do ARC:** descubra a do controller já instalado e use **a mesma** no scale set. Uma versão
   diferente faz o controller apagar o `AutoscalingRunnerSet` sem erro: o job fica `queued` para sempre.
   ```bash
   helm list -n arc-runners -o yaml | grep -E "name:|chart:"
   ```
4. **Scale set dedicado** (nunca reaproveite o de outro projeto): preencha o Secret de acesso ao GitHub (de
   preferência um GitHub App, criado à mão em `arc-runners`) e a imagem do runner **por digest** em
   `runner-scale-set.values.yaml`, depois:
   ```bash
   helm install ayko-ci-mcpsankhyaaddon-deploy -n arc-runners --version <a mesma do controller> \
     -f deploy/arc/runner-scale-set.values.yaml \
     oci://ghcr.io/actions/actions-runner-controller-charts/gha-runner-scale-set
   ```
   O nome da release **é** o rótulo de `runs-on` do workflow. O ServiceAccount vai em
   `template.spec.serviceAccountName` (nunca em `controllerServiceAccount.name`).
5. **GitHub:** crie o *environment* `production` com *required reviewers* e restrinja-o à branch `main`.
6. **Secrets à mão** em `mcp-sankhya`: `mcp-secrets` e `admin-secrets` (veja o README do chart).
7. **`values-prd.yaml`:** preencha todos os `REPLACE-*` por PR revisado. O workflow recusa enquanto restar um.

## Rodar um deploy
`Actions → deploy → Run workflow` (branch `main`) com os dois digests (`sha256:<64 hex>`) que o `image.yml`
publicou. Depois da aprovação do *environment*, o workflow, nesta ordem:
1. valida os digests (formato, e diferentes entre si) e recusa `REPLACE`;
2. **`cosign verify`** dos dois, contra a identidade do `image.yml` deste repositório;
3. confere, no cluster, os **nomes** das chaves de `mcp-secrets` e `admin-secrets` (nunca os valores);
4. `helm lint` e `helm template` com os valores de produção;
5. `helm upgrade --install` (sem `--wait` na primeira instalação) e `rollout status` dos dois Deployments.

## O que isto NÃO garante
- **O runner lê Secrets do namespace.** O Helm guarda cada release em Secrets de nome variável, então o
  `Role` precisa de `secrets` em todo o namespace e inclui `mcp-secrets`/`admin-secrets`. Risco aceito, com estas
  mitigações: só `workflow_dispatch` e só `main`, *environment* com aprovadores, scale set dedicado com
  `maxRunners: 1`, `CODEOWNERS` e assinatura conferida antes de tocar o cluster.
- **Rollback:** `helm rollback` não desfaz migrações (são só de acréscimo). Veja o runbook 07.
- Uma NetworkPolicy só vale se a CNI do cluster a aplica.
