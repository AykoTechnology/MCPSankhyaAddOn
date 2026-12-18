# ADR-0009 — Duas imagens, dois processos: plano de dados (`/mcp`) e UI de gestão

**Status:** Aceita · **Data:** 2026-12-18 · **Complementa:** ADR-0008

## Contexto
O `/mcp` e a UI de gestão já eram processos diferentes (ADR-0008), mas saíam de uma única imagem e
de um único `Dockerfile`, com um único `CMD`. O plano de dados guarda as credenciais do Sankhya e
fala com o ERP. A UI guarda o segredo OIDC, grava política e tokens e é aberta por pessoas num
navegador. Quem compromete um não deveria herdar o outro.

## Decisão
- **Uma construção, duas imagens** (`--target mcp` e `--target admin`). Um `docker build .` sem alvo
  gera o plano de dados.
- **Cada imagem leva só o código do seu processo.** A imagem `mcp` não tem `dist/admin/ui` nem
  `dist/cli`; a imagem `admin` não tem `http`, `stdio`, `app`, `server` nem `sankhya/login`. Um teste
  (`test/security/process-separation.test.ts`) calcula o grafo de imports de cada entrada e exige
  que a lista de remoção do `Dockerfile` seja exatamente a que o grafo permite.
- **Segredos separados:** só o `mcp` lê `SANKHYA_*`, `AYKO_API_KEY` e `ENTRA_*`; só a UI lê
  `ADMIN_OIDC_*`. Um teste garante que cada configuração ignora as variáveis do outro processo.
- **Migrações são um passo à parte.** A CLI está na imagem `admin` (`node dist/cli/admin.js migrate`).
  Fora de `dev`, o `/mcp` **não** altera o esquema: confere (`pendingMigrations`) e se recusa a subir
  com migração pendente. `MCP_AUTO_MIGRATE=true` devolve o comportamento antigo, para ambientes
  descartáveis. Assim a conta do banco do `/mcp` não precisa de DDL.
- **Imagem endurecida:** base *distroless* `nonroot` fixada por digest, usuário numérico
  `65532:65532` (a plataforma consegue verificar `runAsNonRoot`), arquivos da aplicação de dono root
  (o processo não reescreve o próprio código), sem `*.map`, sem shell, sem `curl`, sem `ADD` e sem
  segredo em `ENV`/`ARG`. O `HEALTHCHECK` é um script Node (`docker/healthcheck.cjs`) que envia o
  `Host` público para a UI, que recusa qualquer outro (defesa contra *DNS rebinding*).
- **Topologia local** em `deploy/compose.yaml`: `migrate` (uma vez), `mcp` e `admin`, com sistema de
  arquivos somente leitura, sem capabilities, `no-new-privileges`, portas só em `127.0.0.1` e o banco
  numa rede interna sem saída. Serve para conferir a separação; não é o deploy de produção.

## Consequências
- Dois artefatos para assinar, publicar e atualizar, com versões que andam juntas (mesmo commit).
- A UI continua carregando o *código* do catálogo de tools, e por ele o cliente do Sankhya, porque o
  editor precisa dos metadados das tools. Ela não recebe credencial nem rota até o ERP. Separar os
  metadados das tools do código que as executa tiraria isso da imagem; fica como melhoria.
- A sincronização com o Entra ainda roda dentro do `/mcp`, então o plano de dados guarda o segredo do
  Graph. Mudá-la para o processo da UI deixaria o `/mcp` sem permissão de gravar usuários; fica como
  decisão a tomar.
- Os digests das imagens-base mudam com o tempo: o Renovate (`docker:pinDigests`) propõe as
  atualizações por PR.
