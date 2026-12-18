# Fase 2 — status (deploy)

Branch `claude/phase-2-deploy`. Decisão: ADR-0009.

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
1. Infraestrutura como código (plataforma a decidir): rede privada até o Sankhya, Key Vault com
   identidade gerenciada, PostgreSQL com acesso privado e uma conta de banco por processo.
2. Pipeline: varredura de dependências e de imagem, SBOM, assinatura e promoção por ambiente.
3. Observabilidade: coletor OTLP, alertas e destino da auditoria que só aceita acréscimo.
4. Decidir se os metadados das tools saem do código que as executa (ADR-0009, Consequências).

## Sincronização do Entra na UI (feito)
Movida para o processo da UI, com *lease* no banco para várias réplicas. O `/mcp` não lê `ENTRA_*`
nem importa `src/entra/**`. A plataforma decidida é Kubernetes interno, sem exposição pública.

## Depende de fora
- Cluster Kubernetes interno (assinatura e rede); caminho de rede até o Sankhya
  (`10.2.18.86`); cobrança do GitHub Actions ou um agente do Azure Pipelines.
