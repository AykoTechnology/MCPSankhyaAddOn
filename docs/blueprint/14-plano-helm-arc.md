# 14 — Plano: Helm chart + piloto de deploy via ARC

> **Estado (2026-12-18): implementado, nunca aplicado num cluster.** O chart está em
> `deploy/helm/mcp-sankhya/`, o ARC em `deploy/arc/` e o workflow em `.github/workflows/deploy.yml`.
> Este documento guarda o plano original; a seção **"Implementação: o que mudou em relação ao plano"**,
> no fim, lista cada divergência, os riscos aceitos e as pendências. Onde o texto abaixo divergir dela,
> vale a seção final.

Este documento foi o plano de implementação da fatia de deploy real em cluster. Serviu como briefing
para construir o chart Helm e o piloto de deploy via Actions Runner Controller (ARC) do GitHub,
aplicando as convenções e lições já validadas no repositório irmão `AykoTechnology/Helm` (n8n,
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
    (`gcr.io/distroless/nodejs22-debian13:nonroot`; a base debian12 reprovou na varredura por `libc6`/`libssl3`), sem shell.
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

---

## 7. Implementação: o que mudou em relação ao plano

### 7.1. O que existe

| Peça | Onde |
|---|---|
| Chart (Deployments, Services, PDBs, ConfigMaps, ServiceAccounts, NetworkPolicies, PostgreSQL, Jobs de hook, RBAC de rotação) | `deploy/helm/mcp-sankhya/` |
| `values.yaml`, `values.schema.json` (recusa chave desconhecida), `values-prd.yaml` (com `REPLACE-*`), `ci/values-ci.yaml` (dados falsos, não roteáveis) | idem |
| Namespace, RBAC do runner e *values* do scale set | `deploy/arc/` |
| Workflow de deploy (`workflow_dispatch`, só `main`, `production`) | `.github/workflows/deploy.yml` |
| Verificador de chaves dos Secrets feitos à mão, no cluster e no arquivo | `scripts/k8s/check-live-keys.mjs`, `scripts/k8s/check-secret-env.mjs --chart` |
| Testes | `test/unit/helm.test.ts`, `deploy-workflow.test.ts`, `k8s-secrets.test.ts`, `pipeline.test.ts` |

O Kustomize (`deploy/k8s/`) continua e **não foi apagado**: o chart convive com ele até o Helm ser
validado em produção. Os testes comparam o `securityContext`, as sondas e os recursos dos dois.

### 7.2. Divergências em relação ao plano, e por quê

1. **Sem subchart Bitnami.** O PostgreSQL é um `StatefulSet` próprio com a imagem oficial `postgres:17-bookworm`,
   fixada por digest (`sha256:d37cf83f…`, resolvido em 2026-12-18 no espelho `public.ecr.aws/docker/library`;
   **não** conferido no Docker Hub). Motivos: o resto do projeto exige imagem por digest, varrida e assinada;
   Pod Security `restricted` com raiz somente leitura; TLS verificado pela aplicação; menos tipos de recurso
   para o RBAC do runner. Não consegui verificar daqui o estado do catálogo de imagens da Bitnami em 2025.
   O uid/gid 999 da imagem oficial é uma **suposição** (não consegui ler a configuração da imagem).
2. **Hooks, não "migrar antes com `mcp.enabled=false`".** Os Jobs são hooks do Helm:
   `db-provision` em `post-install,pre-upgrade,post-upgrade` (peso 0) e `release` em
   `post-install,pre-upgrade` (peso 10), política `before-hook-creation,hook-succeeded` (um Job que falha fica
   para ler os logs). O plano sugeria `post-upgrade`, que só roda depois de os Deployments novos subirem
   (o mesmo impasse que o próprio plano descreve), e desligar `mcp`/`admin` numa release existente apagaria
   cargas em execução. **A primeira instalação roda sem `--wait`**: os hooks `post-install` rodam depois dos
   recursos e os pods reiniciam algumas vezes até os papéis e o esquema existirem; depois, `rollout status`.
   Atualizações usam `--wait`.
3. **Secrets divididos em dois grupos.**
   - **Do chart** (gerados, com `helm.sh/resource-policy: keep`): `mcp-sankhya-db-credentials` (senhas, 40
     caracteres aleatórios, preservadas por `lookup`), `mcp-db`, `admin-db`, `migrate-db` (só `DATABASE_URL`,
     `sslmode=require`), `mcp-sankhya-postgres-tls` e `mcp-sankhya-postgres-ca` (só a CA pública; certificado
     por 3650 dias).
   - **À mão** (credenciais externas): `mcp-secrets` e `admin-secrets`, **sem** `DATABASE_URL`; não há
     `migrate-secrets`. Os pods leem os dois por `envFrom`. O modo `--chart` do verificador impõe isso.
4. **TLS verificado.** `sslmode=require` do `pg` verifica cadeia e nome: o servidor usa um certificado com o
   nome do Service, e os pods confiam na CA por `NODE_EXTRA_CA_CERTS` (Secret só com `ca.crt`).
5. **Chart publicado: adiado.** O deploy usa o chart do próprio repositório (`deploy/helm/mcp-sankhya`), sem
   pacote OCI. Publicar no GHCR (e torná-lo público à mão) fica para quando houver mais de um ambiente.
6. **Workflow separado do `image.yml`.** `image.yml` continua sem credenciais de cluster (regra do
   `AGENTS.md`). `deploy.yml` é `workflow_dispatch` com os dois digests como *inputs* (opção B do plano), só
   roda em `main`, atrás do *environment* `production`, e **não constrói nada**. Opção A foi descartada
   porque `workflow_run` não recebe os `outputs` do job de release.
7. **`image.yml` ganhou `azure/setup-helm`** no job `verify`, para os testes de renderização rodarem no CI
   (sem `helm` os testes de renderização são pulados em silêncio: rode-os com `HELM_BIN` ou com `helm` no `PATH`).

### 7.3. Impactos

- **Segurança do cluster:** o runner usa o ServiceAccount `ayko-ci-mcpsankhyaaddon-deploy-sa` com um `Role`
  só no namespace `mcp-sankhya` (sem `ClusterRole`, sem `*`, sem `exec`, sem apagar PVC, sem criar
  namespace). **Risco aceito:** o Helm guarda cada release em Secrets de nome variável
  (`sh.helm.release.v1.*`), então o `Role` precisa de `get/list/create/update/patch/delete` em `secrets` de
  todo o namespace. Logo, o runner **consegue ler** `mcp-secrets` e `admin-secrets`. Mitigação: só
  `workflow_dispatch`, só `main`, *environment* `production` com aprovadores, scale set dedicado e efêmero
  (`maxRunners: 1`), `CODEOWNERS` cobrindo `deploy/`, `.github/workflows/` e `scripts/k8s/` (o *handle* ainda é um `TODO`), e assinatura conferida antes de
  qualquer acesso ao cluster.
- **Registro da release:** o Helm guarda os manifestos renderizados (inclusive os Secrets gerados) num Secret
  do próprio namespace. Quem lê Secrets lê as senhas do banco. O mesmo vale para o `lookup`.
- **`helm template` mostra segredos descartáveis:** a saída de `helm template` traz senhas aleatórias que não
  são as do cluster. Nunca aplique essa saída.
- **Supply chain:** o `cosign verify` dos dois digests contra a identidade do `image.yml` roda antes de
  qualquer comando no cluster. Um digest empurrado por outro fluxo falha ali.
- **Rotação:** a senha do banco rotaciona apagando as chaves de `mcp-sankhya-db-credentials` e fazendo um
  `helm upgrade` (o `db-provision` roda de novo); a do superusuário só vale no `initdb` e é manual.
  Runbook 02 atualizado.
- **Custo operacional novo:** o PostgreSQL deixa de ser infraestrutura de um DBA e passa a ser responsabilidade
  desta equipe (volume, atualização de versão menor, backup).

### 7.3.1. CA interna para o ERP (decisão de 2026-12-19)

O ERP fica atrás de um proxy reverso com certificado wildcard emitido pelo AD CS. O `/mcp` confia nessa CA **só para a
conexão com o ERP** (`SANKHYA_CA_FILE`, um `ConfigMap` feito à mão com a chave `ca.crt`, montado por
`mcp.erpCa.configMapName`), e **nunca** desliga a verificação do certificado. Decisão: isso em vez de ampliar
`NODE_EXTRA_CA_CERTS`, que vale para o processo inteiro (Postgres, OTLP) e já aponta para a CA do banco do chart (o Node lê um
único arquivo). O arquivo é validado na partida (certificados públicos, não vencidos, no máximo 10); falha de leitura
derruba o processo em vez de cair para "sem CA extra".

### 7.4. Pendências (nada disso foi feito nem verificado)

- **Backup do PostgreSQL: pendente, sem bloqueio na etapa de testes em produção; bloqueia o uso real.** O chart não faz
  backup. Sem backup cifrado e um teste de restauração (`deploy/db/README.md`), não coloque usuários reais nem
  dependência de negócio. Condições da etapa de testes: [15](15-checklist-go-live.md).
- **Nunca aplicado num cluster**, nem renderizado por `kubectl apply`. Validado só por `helm lint`,
  `helm template` (31 recursos), `kubeconform` (Kubernetes 1.34) e pelos testes.
- **`docker build` nunca executado.** Sem imagens publicadas (cobrança do GitHub Actions) não há digest real
  para o `deploy.yml`.
- **Comportamento em tempo de execução não verificado:** uid 999 da imagem do PostgreSQL com raiz somente
  leitura e `fsGroup`, `hostssl` com `scram-sha-256`, e o certificado casando com o nome do Service.
- **`values-prd.yaml`:** todos os `REPLACE-*` (URL do ERP, URL e *tenant* da UI, CIDR do ERP, proxy de saída,
  grupo de operadores) precisam de um PR revisado. O workflow recusa enquanto restar um.
- **Secrets à mão:** `mcp-secrets` e `admin-secrets` continuam manuais (`check-secret-env.mjs --chart`); o
  workflow só confere os **nomes** das chaves.
- **ARC:** versão do `gha-runner-scale-set` igual à do `arc-gha-rs-controller` instalado; Secret de acesso ao
  GitHub (de preferência GitHub App); imagem do runner fixada por digest; `ayko-ci-mcpsankhyaaddon-deploy-sa`
  criado antes do primeiro job.
- **GitHub:** *environment* `production` com *required reviewers*; `CODEOWNERS` com o *handle* real;
  cobrança do Actions.
- **Imagens privadas no GHCR:** podem exigir `image.pullSecrets` (credencial externa).
- **Saída até o Entra:** `networkPolicy.admin.graphEgress` (proxy de saída) ou política por nome (Cilium/Calico).
- **Mantidos como estavam:** URL `https` do ERP de produção, usuário técnico somente leitura no Sankhya,
  rotação das credenciais que passaram por sessões de teste, registro do app Web no Entra.
