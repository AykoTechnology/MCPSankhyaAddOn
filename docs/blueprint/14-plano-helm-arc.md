# 14 — Plano: Helm chart + piloto de deploy via ARC

Este documento é o plano de implementação da próxima fatia da Fase 2 (deploy
real em cluster) — ainda não implementado. Serve como briefing para a sessão
de agente que for construir o chart Helm e o piloto de deploy via Actions
Runner Controller (ARC) do GitHub, aplicando as convenções e lições já
validadas em produção no repositório irmão `AykoTechnology/Helm` (n8n,
supabase, superset, airflow, openmetadata, appsankhyaom, synapse).

Decisões já tomadas, vinculantes para quem implementar:

- Postgres próprio, deployado junto com a aplicação (não um banco externo).
- Só produção neste primeiro PR — sem Dev/UAT ainda.
- O chart fica neste repositório, não em `AykoTechnology/Helm` — mas
  replicando as convenções de lá.
- O runner scale set do ARC precisa ser criado do zero (nenhum
  pré-requisito de cluster existe ainda para este projeto).

## 1. Contexto — o que já existe, não redesenhar

Ler antes de escrever qualquer template: `deploy/k8s/README.md`,
`deploy/k8s/base/*.yaml`, `deploy/k8s/migrate/*.yaml`, `deploy/db/README.md`,
`Dockerfile`, `.github/workflows/image.yml`, `docs/adr/0009-*` (duas
imagens/dois processos), `docs/adr/0007-*` (papéis/política em Postgres) e
`docs/runbooks/07-deploy-e-migracoes.md` — a arquitetura já está decidida e
documentada; o trabalho aqui é **traduzir fielmente** para Helm. Conferir a
`main` atualizada antes de começar: este projeto tem PRs mergeadas com
frequência (as mais recentes mudaram exatamente a parte de banco/migração
usada neste documento).

Fatos confirmados (conferidos no código/documentação, não suposição):

- **Dois processos, duas imagens**, do mesmo `Dockerfile` via `--target`:
  - `ghcr.io/aykotechnology/mcpsankhyaaddon/mcp` — plano de dados (`/mcp`,
    `/healthz`, `/readyz`), porta `8080`, único com credencial do Sankhya.
  - `ghcr.io/aykotechnology/mcpsankhyaaddon/admin` — UI de gestão + CLI de
    admin/migração, porta `8081`. Também é a imagem do Job de migração
    (`args: ["dist/cli/admin.js", "release"]` — este comando migra o schema
    E reaplica os privilégios DML dos dois outros papéis numa chamada só,
    rodando com o login DDL `mcp_migrator`).
  - As duas já são publicadas por `.github/workflows/image.yml` (build,
    scan Trivy, assinatura cosign keyless, SBOM, attestation) — sempre por
    digest, nunca por tag móvel. Esse workflow expõe
    `needs.image.outputs.mcp`/`.admin` (os digests) no job `release`. Não
    mexer nesse workflow de build/publish — só consumir o resultado dele.
  - As duas rodam como usuário numérico não-root `65532:65532`
    (`gcr.io/distroless/nodejs22-debian12:nonroot`), sem shell.
- **Namespace fixo: `mcp-sankhya`** — hardcoded em todo lugar
  (`MCP_ALLOWED_HOSTS: mcp-sankhya.mcp-sankhya.svc.cluster.local,...`,
  NetworkPolicies, etc.). O chart precisa de um guard `fail()` exigindo
  release name E namespace literalmente `mcp-sankhya` (mesmo padrão de
  `supabase.validateNamespace`/`appsankhyaom` no `AykoTechnology/Helm`).
- **Zero Ingress.** Cluster interno, só alcançável pela rede da empresa. Os
  dois Services são `ClusterIP`. Não criar Ingress — é decisão de
  arquitetura documentada, não omissão a corrigir.
- **Pod Security Standard `restricted` reforçado pelo próprio cluster** no
  `Namespace`. Os `securityContext` já existentes em `mcp.yaml`/`admin.yaml`/
  `job.yaml` satisfazem isso — reproduzir exatamente, nunca afrouxar
  (`runAsNonRoot`, `runAsUser/Group: 65532`, `seccompProfile: RuntimeDefault`,
  `allowPrivilegeEscalation: false`, `readOnlyRootFilesystem: true`,
  `capabilities: drop: [ALL]`, `automountServiceAccountToken: false` nas 3
  ServiceAccounts).
- **NetworkPolicies default-deny + allow explícito** — reproduzir
  fielmente, com os CIDRs/hosts como campos de `values.yaml` (hoje são
  `REPLACE-*` no Kustomize puro). Dependência real de segurança, não
  cosmética.
- **Três ServiceAccounts sem token de API** (`mcp`, `admin`, `migrate`).
- **Três Secrets, três papéis de banco diferentes** (ver
  `deploy/k8s/README.md`, tabela "Secrets"):
  - `mcp-secrets`: `DATABASE_URL` (DML), `SANKHYA_USER`, `SANKHYA_PASSWORD`,
    `AYKO_API_KEY`, `AUDIT_HMAC_KEY`, opcional `OTEL_EXPORTER_OTLP_HEADERS`.
  - `admin-secrets`: `DATABASE_URL` (DML), `ADMIN_OIDC_CLIENT_ID`,
    `ADMIN_OIDC_CLIENT_SECRET`, `ADMIN_OIDS`/`ADMIN_GROUP_IDS`, opcional
    `ENTRA_*` (todas as quatro ou nenhuma).
  - `migrate-secrets`: `DATABASE_URL` (DDL, único com permissão de schema).
  - Nenhum desses três Secrets pode ser gerado pelo chart — não são senhas
    inventadas (`SANKHYA_*`, `AYKO_API_KEY`, `ADMIN_OIDC_*`, `ENTRA_*` são
    credenciais externas reais). Só a senha do Postgres pode usar
    `lookup`+`randAlphaNum`.
- **ConfigMaps não-secretos** (`mcp-config`, `admin-config`) viram campos
  normais de `values.yaml`.
- CI de build de imagem já existe e publica certo — falta só o deploy.

## 2. Chart Helm — estrutura

Sugestão de local: `deploy/helm/mcp-sankhya/` (ao lado do `deploy/k8s/`
existente — não apagar o Kustomize até o Helm estar validado em produção).

### 2.1. Estrutura do chart
- `Chart.yaml`: `name: mcp-sankhya`, dependência remota
  `bitnami/postgresql` (`helm dependency update`), mesmo padrão já usado
  pelo `openmetadata-dependencies`/`synapse` no `AykoTechnology/Helm`.
- `templates/validations.yaml`: `fail()` se `.Release.Name` ou
  `.Release.Namespace` diferentes de `mcp-sankhya`.
- `templates/namespace.yaml`: só se o chart for responsável por criar o
  namespace (normalmente é o workflow via `--create-namespace`) — se for o
  workflow, documentar os 4 labels de Pod Security no README em vez de
  templar aqui.
- `templates/serviceaccounts.yaml`, `templates/rbac.yaml`,
  `templates/networkpolicies.yaml`, `templates/configmaps.yaml`,
  `templates/mcp.yaml` (Deployment+Service+PDB), `templates/admin.yaml`
  (Deployment+Service+PDB) — tradução 1:1 dos YAMLs atuais, com
  `image.registry`/`repository`/`digest` (nunca `tag`) vindos de
  `values.yaml`, e todo campo hoje `REPLACE-*` virando campo de
  `values.yaml` sem default (ou com `fail()` se vazio).
- `templates/secrets.yaml`: só a geração/preservação das senhas do
  Postgres (ver 2.2) — os outros campos dos 3 Secrets nunca são gerados
  aqui.

### 2.2. Postgres com três papéis (DML, DML, DDL)

Mecanismo confirmado em `deploy/db/README.md`:

- Três logins: `mcp_app` (DML, `/mcp`), `admin_app` (DML, UI + sync do
  Entra), `mcp_migrator` (DDL, dono das tabelas). Nenhum é superusuário;
  `PUBLIC` não tem nada.
- Criação dos 3 papéis via `node dist/cli/admin.js db-provision` (imagem
  `admin`), rodado contra uma conexão com `CREATEROLE`, lendo as senhas de
  `MCP_APP_PASSWORD`/`ADMIN_APP_PASSWORD`/`MIGRATOR_PASSWORD` por variável
  de ambiente (nunca argumento de linha de comando). Rodar de novo
  rotaciona as senhas sem recriar os papéis.
- A cada release, o Job (`dist/cli/admin.js release`, login
  `mcp_migrator`) migra o schema e reaplica os privilégios DML — não cria
  os papéis, só os referencia.

Tradução para o chart, dado que o Postgres passa a ser deployado por ele
(e não há mais um DBA humano rodando `db-provision` manualmente numa
instância nova):

- `templates/secrets.yaml` gera as 3 senhas de aplicação
  (`lookup`+`randAlphaNum`) mais a senha do superusuário do
  `postgresql.auth` (usada só pelo bootstrap, nunca pelos 3 processos).
- `templates/db-provision-job.yaml`: roda `db-provision` com o
  superusuário do Postgres do próprio release. Hook
  `post-install,post-upgrade` (precisa do Postgres do mesmo release já de
  pé — nunca `pre-install`) + `hook-delete-policy:
  hook-succeeded,hook-failed` (nunca `before-hook-creation`), com
  hook-weight menor que o Job de `release` (precisa terminar antes dos
  papéis serem referenciados).
- O Job de `release` usa a senha de `mcp_migrator` já gerada.
- **Tensão a resolver antes de implementar, não decidir sozinho**:
  `deploy/db/README.md` trata a instância do Postgres como infraestrutura
  externa pré-existente ("em uma instância sem IP público") — o desenho
  atual do projeto não prevê o banco sendo deployado junto. Confirmar essa
  mudança de arquitetura antes de implementar (pode ficar restrita a este
  ambiente, preservando a opção de apontar para uma instância externa via
  `postgresql.enabled: false` no futuro).

### 2.3. Job de migração — ordem correta sob Helm

`src/app.ts` recusa subir sem as migrações aplicadas
(`MCP_AUTO_MIGRATE=false` em produção) — não é só o `/readyz` que falha, o
processo nem termina de inicializar. Sob `helm upgrade --install --wait`,
um hook `post-install` nunca teria chance de rodar antes do `--wait`
estourar o timeout esperando `mcp`/`admin` ficarem `Ready` (que nunca
ficam sem a migração) — mesma classe de impasse já catalogada no
`charts/airflow` do `AykoTechnology/Helm`.

`docs/runbooks/07-deploy-e-migracoes.md` já documenta a ordem certa:
migrar primeiro (`db-provision` → `release`), só depois subir `mcp`, só
depois `admin` — a mesma ordem de duas fases que `deploy/k8s/README.md`
implementa hoje via `kubectl create -k migrate && wait` seguido de
`kubectl apply -k base`. Replicar essa ordem em duas fases no workflow de
deploy, nunca dentro de um `helm upgrade --wait` único:

1. Aplicar e esperar os dois Jobs (`db-provision`, `release`) completarem
   — via `helm template --show-only` + `kubectl apply`, ou um primeiro
   `helm upgrade --install` com `mcp.enabled=false`/`admin.enabled=false`.
2. Só depois, `helm upgrade` completo com os dois Deployments habilitados.

## 3. Piloto de deploy via ARC — do zero

Seguir o runbook já validado no `AykoTechnology/Helm`:

1. Namespace `mcp-sankhya` com os 4 labels de Pod Security `restricted`
   (confirmar se o chart cria o `Namespace` ou se é manual).
2. `ServiceAccount ayko-ci-mcpsankhyaaddon-deploy-sa` precisa existir de
   fato no namespace `arc-runners` antes do primeiro job.
3. `Role`/`RoleBinding` no namespace `mcp-sankhya` cobrindo todo `kind:`
   que o chart renderiza (conferir com `helm template` real, não "no
   olho"), incluindo o que o subchart `postgresql` do Bitnami templata por
   padrão (`NetworkPolicy`/`PodDisruptionBudget`/`StatefulSet`/
   `PersistentVolumeClaim`), mais `pods`/`replicasets` derivados que
   `--wait` lê.
4. Runner scale set dedicado `ayko-ci-mcpsankhyaaddon-deploy` (nunca
   reaproveitar o de outro projeto). **Atenção**: ao instalar o
   `gha-runner-scale-set`, fixar `--version` explicitamente igual à
   versão já usada pelos outros scale sets do mesmo cluster — uma versão
   diferente da do `arc-gha-rs-controller` instalado faz o controller
   apagar silenciosamente o `AutoscalingRunnerSet` criado (`helm install`
   reporta `STATUS: deployed`, mas o job fica `queued` para sempre).
   Confirmar a versão exata já em uso
   (`helm list -n arc-runners -o yaml | grep -E "name:|chart:"`) antes de
   instalar.
5. `template.spec.serviceAccountName=ayko-ci-mcpsankhyaaddon-deploy-sa` no
   `helm install`/`upgrade` do scale set — nunca
   `controllerServiceAccount.name`.
6. Pacote OCI do chart no GHCR nasce privado — marcar Public manualmente
   após a primeira publicação (separado da visibilidade das imagens
   `mcp`/`admin`, que já são publicadas por `image.yml`).

## 4. Workflow de deploy — encadeamento com o `image.yml` existente

Não recriar build/publish de imagem — só consumir o resultado. Duas
abordagens possíveis:

- **(A) Encadeado via `workflow_run`** no `image.yml` — mas os digests
  saem como `outputs` do job `release`, e um `workflow_run` separado não
  tem acesso direto a esses outputs (limitação real do GitHub Actions).
  Alternativas: (a1) o próprio `image.yml` ganha um job `deploy` no final,
  na mesma execução; ou (a2) um workflow separado que relê os digests
  publicados via `gh api` contra o GHCR.
- **(B) `workflow_dispatch` manual** (mais simples para o primeiro PR) —
  o operador roda manualmente após confirmar os digests publicados,
  passando-os como `inputs`.

Qualquer uma das duas termina em
`helm upgrade --install mcp-sankhya ./deploy/helm/mcp-sankhya --namespace
mcp-sankhya --create-namespace --set mcp.image.digest=... --set
admin.image.digest=... --kube-apiserver ... --kube-token ...
--kube-ca-file ... --wait --timeout <N>s`, autenticando com a
ServiceAccount do próprio Pod efêmero do runner.

**Passo obrigatório antes de aplicar**, já documentado em
`docs/runbooks/07-deploy-e-migracoes.md`: `cosign verify` nos dois
digests, contra a identidade do workflow `image.yml`, antes de qualquer
`helm upgrade`/`kubectl apply`:

```bash
cosign verify ghcr.io/aykotechnology/mcpsankhyaaddon/mcp@<digest> \
  --certificate-identity-regexp '^https://github.com/AykoTechnology/MCPSankhyaAddOn/' \
  --certificate-oidc-issuer https://token.actions.githubusercontent.com
# mesma checagem para o digest do admin
```

**Pendência a resolver antes de implementar**: como os 3 Secrets de
credenciais externas chegam ao cluster — hoje é processo manual via
`check-secret-env.mjs`, fora de qualquer pipeline. Decidir se isso
continua 100% manual ou se parte vem de GitHub Secrets no novo workflow.

## 5. Validação antes de qualquer deploy real

- `helm dependency update && helm lint && helm template` localmente,
  confirmando que todo `REPLACE-*` do Kustomize atual virou campo de
  `values.yaml`.
- Os dois guards de `fail()` exercitados deliberadamente.
- Comparar o `helm template` renderizado contra o `kubectl kustomize
  deploy/k8s/base` atual — qualquer diferença de
  `securityContext`/`NetworkPolicy`/probes precisa ser justificada.
- Nunca deployar em produção sem confirmar que é seguro substituir o
  fluxo Kustomize atual.

## 6. Documentação a produzir junto

- `deploy/helm/mcp-sankhya/README.md` explicando a relação com
  `deploy/k8s/` (fonte de verdade, convivência ou substituição).
- Atualizar este `AGENTS.md`/`CLAUDE.md` com uma seção "Chart Helm +
  piloto ARC" no estilo de catálogo de decisões/bugs reais já usado no
  `AGENTS.md` do `AykoTechnology/Helm`.
