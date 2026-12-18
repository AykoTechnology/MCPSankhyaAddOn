# Fase 2 — status (deploy)

Branches `claude/phase-2-deploy`, `-observability` e `-database` (todas mergeadas na `main`). Decisão: ADR-0009.

## Fatia 1 — imagens e separação dos dois processos
- **`Dockerfile` com dois alvos:** `mcp` (plano de dados, o padrão de um `docker build .`) e `admin`
  (UI de gestão e CLI de migrações). Bases fixadas por digest, *distroless* `nonroot`, usuário
  numérico, arquivos de dono root, sem `*.map`, sem segredo em `ENV`/`ARG`, rótulos OCI.
- **Poda por imagem:** a imagem `mcp` não tem `dist/admin/ui` nem `dist/cli`; a `admin` não tem
  `http`, `stdio`, `app`, `server` nem `sankhya/login`. Os dois conjuntos saem do grafo de imports e
  um teste os mantém em sincronia com o `Dockerfile`.
- **`HEALTHCHECK`** por script Node (`docker/healthcheck.cjs`): porta própria de cada imagem e, na UI,
  o `Host` público (a UI recusa qualquer outro).
- **Migrações fora do `/mcp`:** fora de `dev` o plano de dados só confere e recusa subir com migração
  pendente (`MCP_AUTO_MIGRATE=false`, o padrão). A CLI da imagem `admin` aplica. A conta do banco do
  `/mcp` fica sem DDL.
- **`.dockerignore`** reforçado (nenhum `.env*`, chave ou certificado entra no contexto de build).
- **`deploy/compose.yaml`:** topologia local com `migrate`, `mcp`, `admin` e `db`, sistema de arquivos
  somente leitura, sem capabilities e portas em `127.0.0.1`.
- **Renovate** com `docker:pinDigests`; o Azure Pipelines constrói as duas imagens (sem publicar).
- **Testes** (`test/security/process-separation.test.ts`, `test/unit/container.test.ts`): grafo de
  imports de cada processo, variáveis de cada configuração, estrutura e endurecimento do
  `Dockerfile`, `.dockerignore`, compose, sonda de saúde e o portão de migração. Conferi por
  mutação que cada um destes derruba teste: UI importada pelo plano de dados, MCP importado pela UI,
  remoção da poda, segredo em `ENV`, `USER root` e migração sempre automática.

## O que foi verificado e o que não foi
- **Verificado aqui:** a árvore da imagem `mcp` foi reproduzida com os mesmos comandos do `Dockerfile`
  (dependências só de produção, sem `*.map`, com a poda). Ela sobe, responde ao `/mcp` (401 sem token
  e 8 tools com token), devolve 404 para toda rota da UI e passa na sonda de saúde. A árvore `admin`
  resolve todos os imports do ponto de entrada e da CLI.
- **Não verificado:** o `docker build` em si. Este ambiente não tem daemon de Docker, então o
  `Dockerfile`, o `HEALTHCHECK` dentro do contêiner e o `compose.yaml` nunca foram executados. O
  digest da base `node` veio do espelho público da AWS, não do Docker Hub: se não coincidir, o
  `docker build` falha com "not found" e o Renovate ou o CI corrige.
- **Não verificado:** a UI contra PostgreSQL real (os testes usam PGlite) e o login real no Entra.

## Próximas fatias
1. Criptografia em repouso do etcd e da instância do banco (infraestrutura) e o acesso privado,
   TLS e backups do PostgreSQL.
2. Coletor OTLP e o armazenamento write-once da auditoria (da plataforma), mais uma métrica de saúde do sync do Entra.
3. Decidir se os metadados das tools saem do código que as executa (ADR-0009, Consequências).

## Sincronização do Entra na UI (feito)
Movida para o processo da UI, com *lease* no banco para várias réplicas. O `/mcp` não lê `ENTRA_*`
nem importa `src/entra/**`. A plataforma decidida é Kubernetes interno, sem exposição pública.

## Depende de fora
- Cluster Kubernetes interno (assinatura e rede); caminho de rede até o Sankhya
  (`10.2.18.86`); cobrança do GitHub Actions ou um agente do Azure Pipelines.

## Manifests do Kubernetes (feito, não aplicado em cluster)
`deploy/k8s/` (kustomize): namespace com Pod Security `restricted`, `mcp` e `admin` com 2 réplicas,
Services só `ClusterIP`, PodDisruptionBudgets, `NetworkPolicy` com *default deny* e Job de migração
por release (`migrate/`). A UI não tem rota até o ERP; o `/mcp` não alcança Graph nem OIDC. Os
segredos vêm de três Secrets nativos do Kubernetes (decisão: o cofre é o próprio cluster), criados a partir de arquivos fora do repositório e conferidos por `scripts/k8s/check-secret-env.mjs`; nunca do Git.
- **Verificado:** `test/unit/k8s.test.ts` (15 testes) cobre estrutura, endurecimento, ausência de
  exposição pública, separação de segredos, digests e as regras de rede; oito mutações (LoadBalancer,
  raiz gravável, UI com rota ao ERP, saída aberta, segredo trocado, migração automática, PSA
  `baseline`, digest inválido) foram pegas.
- **Não verificado:** nenhum `kubectl apply` ou `kustomize build` (não há cluster nem as ferramentas aqui);
  os valores `REPLACE-*` e os CIDRs vêm do ambiente de vocês; `NetworkPolicy` filtra por IP, então o
  caminho até `graph.microsoft.com` exige proxy de saída ou política por nome (Cilium/Calico).

## Pipeline de release (feito, nunca executado)
`.github/workflows/image.yml`: verificação (tipos, lint, formato, testes com cobertura, build e
`npm audit`) e, para cada imagem (`mcp`, `admin`), build local, **varredura Trivy que falha em
HIGH/CRITICAL com correção**, conferência do usuário `65532:65532` e só então o push. Publica apenas a
partir de `main` e de tags `v*`, nunca de branches de feature nem de PR; assina por digest com
cosign (sem chave, Sigstore), atesta a procedência, anexa o SBOM CycloneDX e não cria tag `latest`.
O job `release` fica atrás do *environment* `production` (aprovação manual) e entrega os
`kustomization.yaml` com os digests (`scripts/release/set-digests.mjs`) como artefato. Ele não tem
credencial de cluster: aplicar é um passo do sistema de implantação de vocês.
- **Verificado:** `test/unit/pipeline.test.ts` (12 testes) cobre permissões, o portão de publicação,
  a ordem varredura → push, assinatura por digest, ausência de `latest`, ausência de acesso ao
  cluster, só o `GITHUB_TOKEN` como segredo e o script de digests; nove mutações foram pegas.
- **Não verificado:** o workflow nunca rodou (a cobrança do GitHub Actions está bloqueada); as
  versões das actions (`trivy-action`, `cosign-installer` e outras) estão por tag e **não por digest**
  até o Renovate abrir o PR de fixação (`helpers:pinGitHubActionDigests`); a assinatura keyless exige
  que o repositório permita `id-token`; um *required reviewers* no environment `production` precisa
  ser configurado nas configurações do GitHub.
- **Fora da pipeline, por decisão:** não há varredura de segredos nem SAST. Ative *secret scanning* com
  *push protection* no GitHub (depende do plano) e escolha uma ferramenta de SAST; ficam como
  pendência. O Azure Pipelines continua como verificação reserva, sem publicar nada.

## Cofre = Secrets nativos do Kubernetes (feito)
Sem External Secrets nem CSI. `base/rbac.yaml` limita o acesso (sem `list`/`watch`), e o checker recusa
arquivo legível por outros, versionado, com chave de outro processo, com placeholder, `DATABASE_URL`
sem `sslmode` ou `AUDIT_HMAC_KEY` curta. **Pré-requisito do cluster, não verificável aqui:** criptografia
em repouso dos `secrets` no etcd e auditoria de acesso. Sem a criptografia, os valores ficam em texto
claro no etcd e nos backups; um Secret nativo só é base64.

## PostgreSQL privado, um papel por processo (feito)
`src/db/access.ts` é a fonte única dos privilégios: `mcp_app` só lê política e tokens (e grava
`tokens.last_used_at`), `admin_app` grava política, sessões e *leases* e **só acrescenta** em
`audit_log`, e `mcp_migrator` é o dono e o único com DDL. Novos comandos na CLI (imagem `admin`):
`db-provision` (DBA, uma vez e para rotacionar), `grants` e `release` (= migrate + grants, o que o Job
roda). Uma tabela sem decisão em `ACCESS` faz o `release` abortar. O checker dos Secrets exige o login
certo em cada `DATABASE_URL`. Passo a passo e requisitos da instância: `deploy/db/README.md`.
- **Verificado:** `test/security/db-roles.test.ts` (21 testes, em PGlite com `SET ROLE`) executa sob
  cada papel os fluxos reais (autenticação por token, carga de política, sessões da UI, sincronização do
  Entra com *lease*, administração de perfis e tokens) e prova as negações (UI não reescreve nem apaga
  a auditoria, `/mcp` não lê sessões nem escreve política, ninguém altera o esquema); 12 mutações pegas.
- **Não verificado:** PostgreSQL real (a aplicação de privilégios por coluna e o `format` rodaram no
  PGlite, que é o motor do Postgres compilado para WebAssembly); a conexão por login e senha (o teste
  alterna o papel na mesma sessão); o `REASSIGN OWNED` de um banco existente; backups e a rede privada.

## Alertas e destino da auditoria (feito)
- `deploy/observability/alerts.yaml`: 9 regras sobre as métricas reais. `test/unit/alerts.test.ts` deriva
  os nomes Prometheus do código (`instruments.ts`) e recusa métrica, rótulo ou código de erro que não
  exista, runbook ausente, agrupamento por identidade e o nível de "aberto" do circuito; seis mutações
  foram pegas.
- `AUDIT_LOG_FILE=stdout` (ConfigMap do `mcp`): a auditoria vira um stream próprio no stdout, marcado
  `"stream":"audit"`. Os testes cobrem o formato, a ausência de valores de filtro, o hash com chave e
  o arquivo append-only; a mutação "hash ignora os filtros" escapava e ganhou teste.
- **Não verificado:** nenhuma regra foi carregada num Prometheus (a tradução OTel → Prometheus
  `.` → `_`, `_total`, `_milliseconds` é a padrão, e pode diferir no pipeline de vocês); o envio do
  stdout a um armazenamento write-once é do cluster; sem coletor OTLP não há métrica alguma, e é o que
  `McpTelemetryMissing` avisa. A sincronização do Entra na UI não emite métrica: o painel `/ops` mostra
  a última execução, mas não há alerta de "sync parada".

## Chart Helm e deploy por ARC (feito, nunca aplicado num cluster)
Branch `claude/plano-helm-arc` (PR #9). Plano, divergências, impactos e pendências em
[14](14-plano-helm-arc.md), seção 7.
- **`deploy/helm/mcp-sankhya/`:** os dois Deployments (cópia fiel dos do Kustomize, comparados por teste), PostgreSQL
  próprio por digest com TLS verificado, NetworkPolicies, Jobs de hook (`db-provision`, `release`), Secrets de banco
  gerados e preservados, `values.schema.json` e *guards* (`fail()`) para nome, namespace, digest, https, CIDR e segredo
  em `extraConfig`.
- **`deploy/arc/`:** namespace, RBAC do runner (um `Role` só no namespace) e *values* do scale set.
- **`.github/workflows/deploy.yml`:** `workflow_dispatch`, só `main`, *environment* `production`, `cosign verify` dos dois
  digests, checagem dos **nomes** das chaves dos Secrets à mão, `helm upgrade --install`. Sem `--wait` na primeira
  instalação.
- **Verificado aqui:** `helm lint`, `helm template` (31 recursos), `kubeconform` (1.34), 45 testes novos (chart renderizado,
  workflow, RBAC, verificador de chaves) e 6 mutações pegas (raiz gravável, `LoadBalancer`, política de hook, `cosign`
  removido, `if` do workflow e recurso faltando no RBAC).
- **Não verificado:** aplicação num cluster, `docker build`, uid 999 e raiz somente leitura do PostgreSQL, `hostssl` e o
  certificado, o ARC, e qualquer execução do workflow (Actions bloqueado por cobrança).
- **Risco aceito:** o runner lê Secrets do namespace (o Helm guarda a release em Secrets de nome variável).
- **Pendente, sem bloqueio na etapa de testes em produção:** backup cifrado e teste de restauração do PostgreSQL do chart (bloqueia o uso real, ver [15](15-checklist-go-live.md)).

