# 16 — Plano: backup e restauração do PostgreSQL

**Estado: plano, nada implementado. Pendência sem bloqueio na etapa de testes em produção; bloqueia o uso real**
(decisão de 2026-12-18, com as condições em [15](15-checklist-go-live.md)). O chart ([14](14-plano-helm-arc.md))
cria o PostgreSQL, mas não faz backup. O plano diz **o que** proteger, **quanto**
perder é aceitável, **como** fazer, o que muda no código e como provar que funciona. Há decisões que só vocês
tomam (seção 9): o plano traz uma recomendação para cada uma.

## 1. O que está em jogo

O banco guarda a **política de acesso** e a **identidade local** do MCP. Ele não guarda dados do ERP (o Sankhya é a
fonte de verdade) nem a trilha de chamadas (essa sai por `stdout` para armazenamento imutável, ver [06](06-observabilidade-e-operacao.md)).

| Tabela(s) | O que perder significa | Dá para refazer? |
|---|---|---|
| `users`, `user_groups` | ninguém é reconhecido | **Sim**: `entra-sync` recria a partir do Entra |
| `profiles`, `profile_tools`, `assignments`, `profile_change_requests` | todo acesso some (403 para todos) | **Não**: é configuração humana; refazer à mão, com risco de errar o que cada perfil libera |
| `tokens` (só o SHA-256) | todos os clientes recebem 401 | **Não**: cada pessoa gera outro; os clientes (segundo cérebro) precisam ser reconfigurados |
| `audit_log` (administrativo) | some o histórico de quem mudou o quê | **Não**; a trilha de chamadas ao ERP **não** está aqui |
| `admin_sessions`, `admin_login_states`, `sync_leases` | só desloga os administradores | Sim (efêmeras) |
| `schema_migrations` | o `release` tentaria reaplicar migrações | Sim (reconstruível, mas vem junto no dump) |

Ou seja, perder o banco derruba o serviço inteiro e custa horas de reconfiguração manual dos perfis.

## 2. Objetivos propostos (a confirmar)

- **RPO ≤ 24 h.** Perfis e atribuições mudam raramente; a auditoria de chamadas vive fora do banco. Um backup diário basta.
  Se vocês quiserem RPO de minutos, é outra solução (seção 4, opção B).
- **RTO ≤ 4 h**, do alarme até o `/mcp` respondendo, com a restauração executada por um runbook ensaiado.
- **Retenção:** 35 dias diários + 12 mensais, imutável. O dump contém nomes e UPN de pessoas do Entra: é dado
  pessoal (LGPD); a retenção precisa de base e de expurgo definidos pelo encarregado.
- **Confidencialidade:** o backup sai do cluster **já cifrado**, com uma chave que o cluster não possui.
- **Integridade e disponibilidade:** o destino é imutável (ninguém, nem o cluster comprometido, apaga ou reescreve) e fica fora do cluster.

## 3. Ameaças que o plano cobre

| Ameaça | Resposta |
|---|---|
| Volume corrompido ou apagado, nó perdido | restauração do dump mais recente |
| `helm uninstall` ou erro humano | o dump independe do release; os Secrets do banco têm `resource-policy: keep` |
| Ransomware ou invasor no cluster | destino com retenção imutável, credencial do cluster **só de escrita**, chave de decifrar fora do cluster |
| Vazamento do próprio backup | cifrado no cliente (`age`), chave privada com 2 pessoas, fora do cluster |
| Migração que estraga os dados | dump imediatamente antes de cada `helm upgrade` (opcional, seção 6) |
| Dump que não restaura | verificação diária de legibilidade e **ensaio de restauração** trimestral |

## 4. Opções avaliadas

| | O que é | Vantagens | Limites |
|---|---|---|---|
| **A. Dump lógico por CronJob** | `pg_dump` diário, cifrado, enviado a armazenamento de objetos | simples; portátil entre versões e clusters; restaura em qualquer PostgreSQL novo; pequeno (o banco é pequeno) | RPO de até 24 h; restauração completa, sem ponto no tempo |
| **B. WAL contínuo + backup base** (pgBackRest ou WAL-G) | arquivamento de WAL com recuperação a um ponto no tempo (PITR) | RPO de minutos; PITR | mais peças (arquivamento, retenção, validação); exige mudar a configuração e a imagem do PostgreSQL; supera a necessidade atual |
| **C. Snapshot do volume (CSI)** | `VolumeSnapshot` do PVC | rápido; bom *antes de um upgrade* | depende da classe de snapshot do cluster; consistência de falha (o PostgreSQL se recupera, mas não é um backup lógico); costuma ficar no mesmo domínio de falha |
| **D. Operador** (CloudNativePG) | troca o StatefulSet por um operador com backup e PITR integrados | resolve backup, HA e PITR de uma vez | refaz o chart e a imagem; novo componente a operar; só vale se já for padrão da plataforma |

**Recomendação:** **A agora**, mais **C** como rede de segurança antes de cada upgrade se o cluster tiver CSI. **B/D**
só se o negócio exigir RPO menor que 24 h. Se a plataforma já tem uma solução padrão de backup (Velero, Kasten),
use-a para o volume (C) **e ainda assim** mantenha o dump lógico (A): ele é o que permite restaurar num banco novo
e provar a restauração.

## 5. Desenho da recomendação (A)

### 5.1. O Job
- `CronJob mcp-sankhya-backup` no namespace `mcp-sankhya`, diário (fora do horário de uso), `concurrencyPolicy: Forbid`,
  `activeDeadlineSeconds`, `backoffLimit` baixo, `successfulJobsHistoryLimit`/`failedJobsHistoryLimit` ≥ 3 (um Job
  que falha fica para ler os logs).
- **Conta de banco própria `mcp_backup`**: membro do papel predefinido `pg_read_all_data` (PostgreSQL 14+), **sem**
  escrita, sem DDL, sem `CREATEROLE`, sem superusuário. Conexão por TLS verificado, como os outros logins.
- Passos: `pg_dump --format=custom --no-owner --no-acl` do banco `mcp` → conferir que o dump é legível
  (`pg_restore --list`) → calcular o SHA-256 → **cifrar com `age`** para a chave pública do Secret → enviar o objeto e o
  manifesto (`nome`, `tamanho`, `sha256`, versão do PostgreSQL, versão do esquema) → sair com erro se qualquer passo falhar.
- Papéis **não** entram no dump: são recriados por `db-provision` e os privilégios por `grants`/`release`.

### 5.2. Segredos e chaves
- `backup-secrets`, **à mão**, como `mcp-secrets` (ver o README do chart): `BACKUP_AGE_RECIPIENT` (chave **pública**) e
  as credenciais do armazenamento, **só de escrita** (sem `delete`, sem `list` se possível).
- A **chave privada** (`age`) nunca entra no cluster: fica no cofre da equipe, com **duas pessoas** que a conseguem
  usar, e uma cópia offline. Sem ela o backup é inútil; sem o dono dela, também. Defina isso antes de ligar o Job.
- A senha do `mcp_backup` é gerada pelo chart, como as demais, no Secret `backup-db` (só `DATABASE_URL`).

### 5.3. Destino
Armazenamento de objetos **fora do cluster**, de preferência em outra conta ou assinatura, com:
versionamento, **retenção imutável** (modo de conformidade/*Object Lock* ou equivalente) pelo prazo de 35 dias,
ciclo de vida para os mensais, criptografia do lado do servidor e acesso privado. Qual nuvem ou MinIO: decisão sua.

### 5.4. Imagem
O Job precisa de `pg_dump` 17, `age` e um cliente de upload. Duas formas, a decidir:
1. **Terceiro alvo `backup` no `Dockerfile`** (cliente PostgreSQL + `age` + uploader), construído e assinado pelo
   `image.yml` como as outras duas, por digest. Mantém a postura da cadeia de suprimentos; amplia o ADR-0009 para três
   imagens e exige atualizar `test/unit/container.test.ts`, `test/security/process-separation.test.ts` e
   `test/unit/pipeline.test.ts`.
2. **Imagens públicas por digest** em *init containers* (uma com `pg_dump`, outra com o uploader). Menos código, mas a
   cifra com `age` precisa de uma terceira peça e de confiar em imagens que não construímos.

Recomendação: **a opção 1**.

### 5.5. Rede
- `NetworkPolicy` do Job: saída **só** para o PostgreSQL e para o endpoint do armazenamento (`networkPolicy.backup.egress`,
  CIDR ou proxy, como `graphEgress`); e o PostgreSQL passa a aceitar entrada também do Job (hoje só dos três clientes).
- `automountServiceAccountToken: false`, Pod Security `restricted`, raiz somente leitura, imagem por digest: igual aos demais.

### 5.6. Monitoramento e alertas
Os alertas entram em `deploy/observability/alerts.yaml`, com `kube-state-metrics` (já pressuposto lá):
- **sem backup bem-sucedido há mais de 26 h** (`kube_cronjob_status_last_successful_time`);
- **Job de backup falhou** (`kube_job_status_failed`);
- **tamanho do dump caiu mais de 50 %** em relação ao anterior (o Job publica o tamanho no manifesto; alerta por script ou métrica);
- **ensaio de restauração vencido** (mais de 100 dias).
Cada alerta aponta para o runbook 08 (a escrever).

### 5.7. Segredos que o chart gera
`mcp-sankhya-db-credentials` e `mcp-sankhya-postgres-tls` têm `resource-policy: keep`, mas **não vão para o dump**. Se o
volume sobrevive e o Secret some, o superusuário fica desconhecido. Em desastre o caminho padrão é **restaurar numa
instância nova**, onde o `helm install` gera credenciais novas e o `db-provision` as aplica; então a perda do Secret
antigo é irrelevante. Para o caso de reaproveitar o volume, guarde um **export cifrado** desses dois Secrets no mesmo
destino (opcional, decidido no momento da implementação).

## 6. Opcional: dump antes de cada upgrade
Um Job de hook `pre-upgrade` (peso menor que o do `release`) que roda o mesmo dump com o sufixo `pre-<revisão>`. Cobre o
caso de uma migração que estraga dados, que o `helm rollback` **não** desfaz. Custa alguns segundos por upgrade; recomendo.

## 7. Restauração (resumo do runbook 08)

1. **Parar o tráfego:** `mcp` e `admin` com 0 réplicas (desligar uma tool não basta: o banco inteiro será trocado).
2. Subir um PostgreSQL novo (o chart) e deixar o `db-provision` criar os três papéis.
3. Baixar o objeto, **conferir o SHA-256 do manifesto**, decifrar com a chave privada **fora do cluster**.
4. `pg_restore --no-owner --role=mcp_migrator --dbname=mcp` num banco vazio (o dono das tabelas é o `mcp_migrator`).
5. `node dist/cli/admin.js release` (migra o que faltar e **reaplica os privilégios**).
6. **Passo de segurança, obrigatório:** o backup é de um instante anterior, então **tokens revogados depois dele voltam a valer,
   usuários desativados voltam ativos e perfis alterados voltam ao estado antigo.** Antes de reabrir o tráfego:
   `entra-sync` (desativa quem saiu) e **revogar todos os tokens** (`token-revoke` por usuário, ou `UPDATE` documentado no
   runbook) obrigando a reemissão; depois comparar o intervalo perdido com a trilha de chamadas (armazenamento imutável)
   e com os registros da UI para refazer mudanças de perfil conhecidas.
7. Subir `mcp` e `admin`; conferir `/readyz`, `/healthz`, uma consulta com um token novo e a lista de perfis.
8. Registrar o incidente e o tempo real (RTO) no runbook.

## 8. Entregas, em ordem

| # | Entrega | Onde |
|---|---|---|
| 1 | Papel `mcp_backup` (`pg_read_all_data`), no `db-provision` e na lista de logins | `src/db/access.ts`, `src/cli/admin.ts`; **testes**: `test/security/db-roles.test.ts` (nega escrita, DDL e `audit_log` além de leitura) |
| 2 | Alvo `backup` na imagem, no `image.yml` e nos testes de contêiner | `Dockerfile`, `.github/workflows/image.yml`, `test/unit/container.test.ts`, `pipeline.test.ts`, ADR-0009 |
| 3 | `CronJob`, `Secret backup-db`, `NetworkPolicy`, valores `backup.*` e *guards* | `deploy/helm/mcp-sankhya/` + `test/unit/helm.test.ts` |
| 4 | `backup-secrets` nas listas de chaves e no verificador | `scripts/k8s/secret-keys.mjs`, `check-secret-env.mjs`, `check-live-keys.mjs` + `k8s-secrets.test.ts` |
| 5 | `batch/cronjobs` no `Role` do runner (um teste exige que o `Role` cubra todo `kind`) | `deploy/arc/rbac.yaml` |
| 6 | Alertas de backup | `deploy/observability/alerts.yaml` + `test/unit/alerts.test.ts` |
| 7 | Runbook 08 (restauração e ensaio), atualização de 02, 07, 15 e do README do banco | `docs/runbooks/` |
| 8 | **Ensaio de restauração real**, num cluster de laboratório, com o tempo medido | evidência no checklist de go-live |

Os itens 1 a 7 são código e documentação e eu posso fazer; o 8 e a escolha do destino dependem de vocês.

## 9. O que preciso que vocês decidam

1. **Destino dos backups:** qual armazenamento de objetos (nuvem, conta, MinIO), com *Object Lock* ou equivalente.
2. **RPO e RTO** aceitáveis (propostos: 24 h e 4 h). Menos que isso muda a solução (B ou D).
3. **Retenção** (proposta: 35 dias + 12 mensais) e a base legal, com o encarregado.
4. **Quem guarda a chave privada** de cifra (duas pessoas) e onde fica a cópia offline.
5. **O cluster tem CSI com `VolumeSnapshot`?** E existe uma ferramenta de backup padrão (Velero, Kasten)?
6. **Imagem de backup própria** (recomendado) ou imagens públicas por digest?

## 10. Critérios de aceite (fecham a pendência de [15](15-checklist-go-live.md), seção 0.1)

- [ ] O CronJob rodou por 7 dias seguidos sem falha, com os alertas testados (provocando uma falha).
- [ ] Um objeto foi baixado, o SHA-256 conferido e a decifra feita **fora do cluster** com a chave privada.
- [ ] **Ensaio de restauração** completo num banco novo: `release` verde, perfis e atribuições idênticos, login e uma consulta funcionando, e o passo 6 de segurança executado. Tempo medido ≤ RTO.
- [ ] Tentativa de apagar ou sobrescrever um objeto com a credencial do cluster é recusada pelo destino.
- [ ] O `mcp_backup` não consegue escrever, alterar o esquema nem ler fora do banco (testes de papéis verdes).

## 11. O que este plano não resolve
Não protege contra um erro **lógico antigo** (um perfil errado há 60 dias) além da retenção; não dá PITR; não cobre a perda
do próprio destino (por isso: outra conta e imutabilidade); e não substitui a alta disponibilidade (a réplica do banco
é uma peça à parte, hoje o PostgreSQL tem uma instância só).
