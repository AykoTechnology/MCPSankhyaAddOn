# 15 — Checklist de go-live (produção)

Lista ordenada do que falta para ligar o servidor em produção, com **quem** faz e **como se prova**. Reúne
o que está espalhado em [03](03-seguranca.md#checklist-de-go-live-de-segurança), [13](13-fase-2-status.md),
[14](14-plano-helm-arc.md) (seção 7) e nos READMEs de `deploy/`. Estado em 2026-12-18: **nada foi aplicado num
cluster**, nenhuma imagem foi publicada e o `docker build` nunca rodou. Marque cada item só com a evidência ao lado.

Legenda de dono: **Plataforma** (cluster, rede, ARC), **DBA/Infra** (banco, backup), **Sankhya** (ERP, add-on),
**Identidade** (Entra), **Segurança**, **Dev** (este repositório), **GitHub admin**.

## Escopo das duas etapas

Decisão de 2026-12-18: a **primeira subida em produção é uma etapa de testes de ambiente e integração**, sem backup
do PostgreSQL. O backup ([16](16-plano-backup-postgresql.md)) fica **pendente e sem bloqueio nessa etapa**, e **volta a
ser bloqueador** da etapa seguinte. A seção 0 vale para as duas; a seção 0.1 só para a etapa de uso real.

**Como instalar:** o passo a passo manual (sem ARC) está em [`docs/testing/test-stage-install.md`](../testing/test-stage-install.md), e a sequência completa de comandos, do zero e com nomes sugeridos, em [`docs/testing/test-stage-commands.md`](../testing/test-stage-commands.md). Nele, dois pontos travam antes de tudo: o ERP precisa de URL **`https`** (o `/mcp` recusa `http` fora de dev) e a UI precisa do registro do app no Entra para alguém conseguir entrar.

**Condições para rodar a etapa de testes sem backup** (todas precisam ser verdadeiras; se uma deixar de ser, o backup passa a bloquear):

- O banco guarda só **política de acesso e identidade local** (perfis, atribuições, tokens, auditoria administrativa). Não guarda dado do ERP nem a trilha de chamadas.
- **Só usuários de teste e administradores**, identificados, com ciência de que perder o banco significa refazer perfis, atribuições e tokens à mão.
- **Os perfis de teste são reproduzíveis**: anote os `profile-save`/`assign` usados (a CLI é a fonte), em lugar privado e **sem token nem segredo**.
- Os usuários voltam sozinhos com `entra-sync`; os **tokens não voltam** (cada pessoa gera outro).
- **Antes de cada `helm upgrade`, quem opera sabe que o volume é a única cópia.** Se quiserem um mínimo manual, um `pg_dump` pontual guardado fora do cluster, **cifrado e nunca no Git**, serve de rede de segurança; ele não substitui o plano 16 e não tem teste de restauração.
- **Nenhum cliente real (o "segundo cérebro" em uso por pessoas de negócio) depende do serviço** nessa etapa.

## 0. Bloqueadores (sem eles, não ligar, nem na etapa de testes)

- [x] **Publicação das duas imagens.** Feito em 2026-12-18: o `docker build` das duas imagens roda na pipeline, a varredura
  passou depois da troca da base para `distroless/nodejs22-debian13:nonroot` e o `release` rodou em `main` (PR #11).
  *Falta conferir:* a visibilidade dos pacotes no GHCR, as duas assinaturas com `cosign verify` (runbook [07](../runbooks/07-deploy-e-imagens.md)) e os digests do artefato do `release`.
- [ ] **Teste do chart num cluster de laboratório** antes de produção (seção 3). *Prova:* os 12 itens da seção 3.
- [ ] **Usuário técnico do Sankhya somente leitura** (hoje os testes usaram um usuário com escrita). *Dono: Sankhya.*
  *Prova:* uma tentativa de escrita com esse usuário é recusada pelo ERP.
- [ ] **Credenciais que passaram por sessões de teste rotacionadas** (usuário técnico, `x-api-key`, senhas de banco).
  *Dono: Sankhya + Plataforma.* *Prova:* runbook [02](../runbooks/02-rotacao-de-credenciais.md) executado, antigas revogadas.

## 0.1. Pendência sem bloqueio na etapa de testes: backup do PostgreSQL

- [ ] **Backup cifrado do PostgreSQL e restauração testada.** O chart não faz backup; o plano está em [16](16-plano-backup-postgresql.md). *Dono: DBA/Infra + Dev.* *Prova:*
  uma restauração num banco limpo, com `node dist/cli/admin.js grants` rodando sem erro e um login de teste funcionando.
  **Não bloqueia** a etapa de testes (condições acima). **Bloqueia** a entrada de usuários reais e qualquer dependência de negócio do serviço.
  *Decisões que faltam* (plano 16, seção 9): armazenamento com Object Lock, RPO/RTO, retenção, guardião da chave `age`, snapshots no cluster.

## 1. Pré-requisitos externos

### Rede e ERP
- [ ] URL **`https`** do ERP de produção (o `/mcp` recusa `http` fora de dev). *Dono: Sankhya.*
- [ ] Rota do cluster até o ERP; CIDR do ERP conhecido para `networkPolicy.mcp.erp.cidr`. *Prova:* um pod de teste no namespace alcança o ERP.
- [ ] A CNI do cluster **aplica `NetworkPolicy`** (sem isso, as regras do chart não valem). *Prova:* um pod sem permissão não alcança o banco.
- [ ] Saída da UI até o Entra: proxy de saída (`networkPolicy.admin.graphEgress`) ou política por nome (Cilium/Calico). Sem isso a sincronização falha fechada.
- [ ] Clientes do `/mcp` e administradores da UI nos namespaces rotulados `mcp-sankhya/access=true` e `mcp-sankhya/admin-access=true`.

### Cluster
- [ ] **Criptografia em repouso dos Secrets no etcd** (`EncryptionConfiguration` com `aescbc` ou KMS). *Prova:* configuração do API server.
- [ ] **Auditoria de acesso a Secrets** no API server; etcd acessível só pelo plano de controle.
- [ ] Namespace criado: `kubectl apply -f deploy/arc/namespace.yaml` (Pod Security `restricted`).
- [ ] Grupo de operadores de Secrets definido (`rbac.secretOperators.groups`); `cluster-admin` raro.
- [ ] Classe de armazenamento para o volume do PostgreSQL, com snapshot ou política de retenção.

### Identidade (Entra)
- [ ] Registro do app **Web** da UI com *redirect* `<ADMIN_PUBLIC_URL>/auth/callback`, claim `groups` no `id_token` e **MFA por Conditional Access**.
- [ ] Registro do app de **sincronização** com `GroupMember.Read.All` e `User.Read.All` (aplicativo, com consentimento do administrador), um segredo e os GUIDs dos grupos.
- [ ] Hostname e certificado da UI (interno), acessível só pela rede corporativa ou VPN.

### GitHub e ARC
- [ ] Cobrança do Actions regularizada.
- [ ] Environment `production` com *required reviewers* e restrito à `main`; `id-token` permitido para a assinatura sem chave.
- [ ] Handle real em `.github/CODEOWNERS` (hoje é `@AykoTechnology/security`, um `TODO`), cobrindo `deploy/`, `.github/workflows/` e `scripts/k8s/`.
- [ ] Renovate rodando e o PR que fixa as actions por digest revisado (hoje estão por tag).
- [ ] ARC (`deploy/arc/README.md`): versão do scale set **igual** à do controller; Secret de acesso ao GitHub (de preferência GitHub App); imagem do runner por digest; ServiceAccount `ayko-ci-mcpsankhyaaddon-deploy-sa` criado (`kubectl apply -f deploy/arc/rbac.yaml`).
- [ ] Imagens privadas no GHCR: Secret `docker-registry` e `image.pullSecrets`, ou pacotes públicos.

## 2. Configuração do repositório

- [ ] `deploy/helm/mcp-sankhya/values-prd.yaml` sem nenhum `REPLACE-*`, **por PR revisado**: URL do ERP, URL e tenant da UI, CIDR do ERP, proxy de saída, coletor OTLP, grupo de operadores. O workflow recusa enquanto restar um.
- [ ] `mcp-secrets` e `admin-secrets` criados à mão, a partir de arquivos fora do repositório (`chmod 600`), validados com
  `node scripts/k8s/check-secret-env.mjs --chart <mcp|admin> <arquivo>` e apagados depois. `AUDIT_HMAC_KEY` estável (≥ 32 caracteres).
- [ ] Coletor OTLP e regras de alerta (`deploy/observability/alerts.yaml`) carregadas num Prometheus; conferir a tradução dos nomes das métricas no pipeline de vocês.
- [ ] Destino da auditoria: o pipeline de logs envia `stream == "audit"` (`AUDIT_LOG_FILE=stdout`) a armazenamento **write-once**, com retenção definida.
- [ ] Caminho de saída dos logs e métricas até a plataforma de observabilidade.

## 3. Teste no cluster de laboratório (antes de produção)

Use as imagens publicadas e valores de laboratório (ERP de Quality, `https` ou o modo de teste documentado).

1. [ ] `helm upgrade --install` **sem `--wait`**; os Jobs `db-provision` e `release` completam; `rollout status` dos dois Deployments.
2. [ ] Os pods sobem com **raiz somente leitura e uid 999** do PostgreSQL (suposição ainda não verificada); sem `CrashLoopBackOff` além das reinicializações iniciais.
3. [ ] `/readyz` do `/mcp` e `/healthz` da UI respondem 200; o PostgreSQL aceita **só `hostssl`** com `scram-sha-256`.
4. [ ] TLS do banco verificado pela aplicação (certificado com o nome do Service, CA em `NODE_EXTRA_CA_CERTS`).
5. [ ] `helm upgrade` seguinte migra em `pre-upgrade` e **não** quebra os Deployments; `helm rollback` volta a carga (e **não** o esquema).
6. [ ] Rotação de uma senha de banco pelo runbook 02, sem indisponibilidade.
7. [ ] `NetworkPolicy`: o `/mcp` alcança só o ERP, o banco e o coletor; a UI não alcança o ERP; ninguém de fora alcança o banco.
8. [ ] Login real na UI pelo Entra com MFA; só os administradores entram. `node dist/cli/admin.js entra-sync --dry-run` mostra contagens plausíveis, depois uma sincronização real.
9. [ ] Criar usuário, perfil, atribuição e token pela UI; uma consulta de produto pelo `/mcp` com esse token, **dentro dos campos do perfil**.
10. [ ] Token desconhecido, expirado ou revogado → 401; usuário sem perfil → 403 (`docs/blueprint/03-seguranca.md`).
11. [ ] O workflow `deploy.yml` roda **com os dois digests reais**: validação, `cosign verify`, conferência das chaves e `rollout status`; um digest sem assinatura do `image.yml` é recusado.
12. [ ] Os logs de uma execução completa revisados: sem PII crua, sem `x-api-key`, sessão ou senha.

## 4. Segurança e qualidade (de [03](03-seguranca.md) e [07](07-qualidade-e-testes.md))

- [ ] Suíte de segurança verde no commit que vai a produção (`npx vitest run`), incluindo allowlist de services e mascaramento.
- [ ] **Evals com um modelo** (`prompts/evals-run.md`, `evals/wave1.json`): acerto de tool ≥ 90% e **100%** em recusa, injeção e privacidade. Registrar o resultado.
- [ ] **Teste de carga:** p95 ≤ 2,5 s e sem erro de infraestrutura nos limites (60/min e 5.000/dia por usuário, 4 simultâneas).
- [ ] **Pentest** antes do go-live e a cada mudança de perfil de acesso; achados altos tratados.
- [ ] Varredura de segredos (*secret scanning* com *push protection*) e uma ferramenta de SAST: **não estão na pipeline**; decidir e ativar.
- [ ] RIPD/DPIA aprovado pelo encarregado (obrigatório antes das tools de pessoas; recomendado já para as de cliente).
- [ ] Repetir a suíte do Quality no ambiente de go-live: casos W01–W07 com `--opp 3056` (confirmar as colunas opcionais de oportunidade como `null`) e a execução em produção (`scripts/e2e/run.mjs --target production`, [guia](../testing/production-run.md)).

## 5. Operação

- [ ] Plantão e canal de alerta para os alertas de `deploy/observability/alerts.yaml`; cada alerta aponta para um runbook (`docs/runbooks/`).
- [ ] Alerta de **sincronização do Entra parada** (hoje não há métrica; o painel `/ops` mostra a última execução). Decidir se vira métrica.
- [ ] Runbooks ensaiados uma vez em laboratório: 01 (ERP fora), 02 (rotação), 03 (revogação), 04 (desligar tool), 07 (deploy e retorno).
- [ ] Plano de retorno: imagens anteriores por digest anotadas; `MCP_DISABLED_TOOLS` e a desativação de usuários conhecidas por quem opera.
- [ ] Limites por usuário e cache ficam **na memória de cada réplica**; com 2 réplicas o limite efetivo dobra. Decidir se basta ou se vira armazenamento compartilhado.
- [ ] Fontes AYKO licenciadas (`woff2`, `ADMIN_FONTS_DIR`) e aprovação da Marca da v1.1, se a UI for usada com a identidade final.
- [ ] Grupo piloto definido e comunicado; 2 semanas sem incidente de segurança antes de ampliar ([08](08-roadmap.md)).

## 6. Ordem sugerida

1. GitHub: cobrança, `production`, CODEOWNERS, ARC → **publicar as imagens** (`image.yml` em `main`).
2. Cluster de laboratório: seção 3 inteira; corrigir o que quebrar (chart, imagens, `NetworkPolicy`).
3. Identidade e rede: Entra, hostnames, `https` do ERP, saída da UI.
4. Criptografia do etcd; usuário técnico somente leitura; rotação das credenciais.
5. `values-prd.yaml` por PR; Secrets à mão; observabilidade e destino da auditoria.
6. **Etapa de testes em produção** (sem backup, condições no início deste documento): deploy pelo `deploy.yml` (primeira instalação sem `--wait`), conferência da seção 3 em produção, testes de ambiente e de integração com usuários de teste.
7. Evals, carga e pentest; RIPD.
8. **Antes do uso real:** backup + restauração do PostgreSQL (seção 0.1), depois o grupo piloto.

## O que este documento não é
Não prova nada por si: cada caixa só vale com a evidência ao lado. Itens marcados como suposição (uid 999,
`hostssl`, certificado, comportamento dos hooks) só deixam de ser suposição depois da seção 3.

## Estado da pipeline em 2026-12-18 (repositório público)
- **O Actions inicia jobs** (o repositório público não depende da cobrança que bloqueava). Verificado em execuções reais.
- **`verify` verde:** tipos, lint, formato, 425 testes (incluindo a renderização do chart com `helm`), build e `npm audit`.
- **`actions/checkout` não funciona neste repositório:** ele usa objetos **SHA-256** e a action inicializa o repositório no
  formato padrão (SHA-1), falhando com `couldn't find remote ref`. Os dois workflows agora fazem o *checkout* com um
  cliente SHA-256 (token só no ambiente do comando; um teste fixa isso). Qualquer **outra** action que clone este repositório
  falhará do mesmo modo; as de terceiros clonam os repositórios delas e não são afetadas.
- **`trivy-action@0.28.0` não existe** (as tags têm prefixo `v`) e o `v0.28.0` referencia um `setup-trivy` removido:
  trocado por `v0.36.0`, fixado por commit.
- **`docker build` e varredura:** as duas imagens construíram. A base `debian12` reprovou por `libc6` e `libssl3`; com a `distroless/nodejs22-debian13:nonroot` a varredura passou e o `release` rodou em `main` (PR #11).
- **Repositório público:** o histórico e a árvore foram varridos: nenhuma credencial real (só *placeholders* e nomes de
  Secrets). Há duas menções ao IP interno do ERP de Quality (`10.2.18.86`) em `docs/blueprint/13-fase-2-status.md` e
  `docs/testing/e2e-scenario.md`: revise se quer manter a topologia interna visível. O `CODEOWNERS` ainda tem o `TODO` do handle.
  Confirme a visibilidade dos pacotes no GHCR depois da primeira publicação.

