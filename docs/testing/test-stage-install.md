# Subida da etapa de testes em produção (instalação manual com Helm)

Roteiro para a **primeira instalação** do chart `deploy/helm/mcp-sankhya` num cluster interno, feita **à mão** por
quem tem `kubectl` e `helm`, sem o ARC. Serve à etapa de testes de ambiente e integração descrita em
[15 – Checklist de go-live](../blueprint/15-checklist-go-live.md) (sem backup do PostgreSQL, só com usuários de
teste). O `deploy.yml` com ARC fica para depois: ele exige o `values-prd.yaml` sem `REPLACE-*` dentro do repositório.

**Comandos prontos:** a sequência completa, do zero, com nomes sugeridos e o arquivo de valores gerado de variáveis, está em
[test-stage-commands.md](test-stage-commands.md); este roteiro explica o que cada passo significa.

**Estado:** nunca foi executado num cluster. Os comandos vêm do README do chart, do `deploy/arc/README.md` e da CLI;
o que não foi verificado está marcado com **(a verificar)**. Se um passo falhar, registre o erro: esta é a primeira
vez que o chart toca um cluster.

## 0. Pontos que travam, a resolver antes

1. **URL `https` do ERP (proxy reverso): existe.** O data plane recusa `http` fora de `dev`, por isso o `https` é
   obrigatório. Três conferências antes de instalar:
   - **Certificado (AD CS, wildcard `*.app.ayko.local`):** o `/mcp` confia nele **só para a conexão com o ERP**, além das CAs
     públicas, por `mcp.erpCa.configMapName` (variável `SANKHYA_CA_FILE` no pod; um arquivo com chave privada, vazio, ilegível
     ou vencido faz o processo **não subir**, de propósito). Passos:
     1. Exporte a **CA raiz** (e as **intermediárias**, se houver) em *Base-64 X.509 (.CER)*: no console de certificados de uma
        máquina do domínio, ou `certutil -ca.cert raiz.cer` no servidor da CA. **Só certificados públicos: nunca a chave.**
     2. Junte-os num `ca.crt` em PEM (`-----BEGIN CERTIFICATE-----`), raiz e intermediárias.
     3. Crie o ConfigMap **antes** do `helm install` (sem ele o pod fica em `ContainerCreating`):
        `kubectl -n mcp-sankhya create configmap erp-ca --from-file=ca.crt=/seguro/ca.crt`
     4. No arquivo de valores: `mcp.erpCa.configMapName: erp-ca` e `mcp.sankhyaBaseUrl: https://<nome>.app.ayko.local`.
     O nome na URL precisa estar coberto pelo wildcard (`erp.app.ayko.local` sim; `a.b.app.ayko.local` não) e **não pode ser
     o IP**. O certificado precisa estar dentro da validade; troque o ConfigMap quando a CA for renovada. O processo lê o arquivo **só na
     partida**: depois da troca, `kubectl -n mcp-sankhya rollout restart deploy/mcp-sankhya`.
   - **DNS `.local` dentro do cluster:** o CoreDNS só resolve `*.app.ayko.local` se tiver um `forward` para o DNS do AD
     para essa zona (e `.local` também é usado por mDNS em algumas imagens). Teste **antes** de instalar, de um pod fora do
     namespace `mcp-sankhya` (nele a `NetworkPolicy` nega a saída), com qualquer imagem que tenha `openssl` ou `curl`:
     `openssl s_client -connect erp.app.ayko.local:443 -servername erp.app.ayko.local -CAfile ca.crt </dev/null`
     e confira `Verify return code: 0 (ok)`. Se o nome não resolver, ajuste o CoreDNS (plataforma) ou use um nome público.
   - **Caminho:** o código monta a URL com `new URL("/mge/service.sbr", base)`, que **descarta qualquer prefixo** da URL
     base. Se o proxy publica o ERP sob um prefixo (`https://host/sankhya/`), informe os caminhos completos em
     `mcp.extraConfig`: `SANKHYA_LOGIN_PATH` e `SANKHYA_ADDON_PATH`.
   - **Rede:** em `networkPolicy.mcp.erp`, o `cidr` e a `port` são os **do proxy reverso** (normalmente `/32` e 443), não os do Wildfly.
2. **App do Entra para a UI: existe.** Faltam, para preencher `admin-secrets` e os valores: o tenant GUID, o client id e o
   segredo do app, o `issuer` (`https://login.microsoftonline.com/<tenant>/v2.0`) e o `ADMIN_OIDS`/`ADMIN_GROUP_IDS`
   de quem administra. O app precisa do *redirect URI* `<ADMIN_PUBLIC_URL>/auth/callback` (tipo Web). Fora de `dev`, a
   **`ADMIN_PUBLIC_URL` tem de ser `https`**, e o chart **não cria Ingress**: a UI só é alcançável por um `https` que a
   plataforma publica por fora do chart (Ingress ou gateway interno, com certificado e nome próprios), e o namespace de quem
   a acessa precisa do rótulo `mcp-sankhya/admin-access=true`. `kubectl port-forward` serve ao `/mcp`, mas **não** ao
   login da UI (daria `http://localhost`, que a configuração recusa). Sem esse `https`, a gestão é só pela CLI (passo 6).
3. **Usuário técnico do Sankhya somente leitura.** Use o definitivo; se não existir ainda, registre por escrito qual
   usuário foi usado e troque-o antes de ampliar o uso.
4. **Valores reais (IP do ERP, proxy de saída) fora do repositório.** O repositório é público. Mantenha o arquivo de
   valores desta instalação numa pasta privada e não o faça PR.

## 1. Imagens (publicadas e conferidas)

Publicadas no GHCR pelo `release` da `main` em `3c615de` (execução 50424013634, 2.ª tentativa). Esta versão **traz a
confiança na CA interna do ERP** (`mcp.erpCa.configMapName`); as imagens anteriores (`0deb576`) não a têm e não servem
com o ERP atrás do AD CS. Os digests abaixo foram resolvidos direto no registry, **de forma anônima**, pela tag
`sha-3c615deba08947b766931d6603733daa5dd7c4d24ee37d29fc0298d281e3ce68` (os dois pacotes estão públicos, e a tag
`sha256-<digest>.sig` de cada assinatura existe):

| Imagem | Digest |
|---|---|
| `ghcr.io/aykotechnology/mcpsankhyaaddon/mcp` | `sha256:829382cb8dfd449e59591ea7bd747342561f4a6092326037b23cd2b796fe1945` |
| `ghcr.io/aykotechnology/mcpsankhyaaddon/admin` | `sha256:413d0cc07bd2fe55a0b148af0c76d887841e010990646ef3b615428b7b75f1a5` |

Uma nova publicação na `main` gera novos digests: use sempre os da execução do `release` que você quer instalar (a tag
`sha-<commit>` aponta para eles). A existência da assinatura não é a verificação dela. Verifique **na sua máquina** antes de instalar:

```bash
for img in mcp admin; do
  cosign verify "ghcr.io/aykotechnology/mcpsankhyaaddon/$img@<digest-de-cima>" \
    --certificate-identity-regexp '^https://github.com/AykoTechnology/MCPSankhyaAddOn/' \
    --certificate-oidc-issuer https://token.actions.githubusercontent.com > /dev/null && echo "$img ok"
done
```

Se o repositório de pacotes for público, os pods puxam sem `imagePullSecrets`. O cluster precisa alcançar `ghcr.io`
(você confirmou que alcança).

## 2. Namespace

```bash
kubectl apply -f deploy/arc/namespace.yaml     # Pod Security "restricted"; release e namespace são mcp-sankhya
```

## 3. Secrets (à mão, fora do repositório)

Dois arquivos `.env` numa pasta privada, `chmod 600`, apagados depois. Chaves em
[`deploy/helm/mcp-sankhya/README.md`](../../deploy/helm/mcp-sankhya/README.md). **Nunca** coloque `DATABASE_URL`
neles: o chart gera as senhas do banco.

```bash
openssl rand -hex 32        # um valor novo para AUDIT_HMAC_KEY; guarde-o, ele não deve mudar entre reinícios
node scripts/k8s/check-secret-env.mjs --chart mcp   /seguro/mcp.env     # imprime só nomes de chave
node scripts/k8s/check-secret-env.mjs --chart admin /seguro/admin.env
kubectl -n mcp-sankhya create secret generic mcp-secrets   --from-env-file=/seguro/mcp.env   --dry-run=client -o yaml | kubectl apply -f -
kubectl -n mcp-sankhya create secret generic admin-secrets --from-env-file=/seguro/admin.env --dry-run=client -o yaml | kubectl apply -f -
shred -u /seguro/mcp.env /seguro/admin.env
```

## 4. Valores desta instalação

Copie `deploy/helm/mcp-sankhya/values-prd.yaml` para um arquivo **fora do repositório** e troque cada `REPLACE-*`:

- `mcp.sankhyaBaseUrl`: o `https` do ERP (ponto 1);
- `networkPolicy.mcp.erp.cidr` e `.port`: o IP e a porta do ERP que os pods alcançam (a regra de rede só vale se a CNI
  aplicar `NetworkPolicy`);
- `admin.publicUrl`, `admin.oidc.issuer` e `admin.oidc.tenantId`: do app do Entra (ponto 2);
- `networkPolicy.admin.graphEgress`: o proxy de saída da UI até o Entra, se houver;
- `rbac.secretOperators.groups`: o grupo da plataforma que pode girar Secrets.

## 5. Instalar (primeira vez: sem `--wait`)

```bash
helm upgrade --install mcp-sankhya deploy/helm/mcp-sankhya -n mcp-sankhya -f /seguro/values-teste.yaml \
  --set mcp.image.digest=sha256:829382cb8dfd449e59591ea7bd747342561f4a6092326037b23cd2b796fe1945 \
  --set admin.image.digest=sha256:413d0cc07bd2fe55a0b148af0c76d887841e010990646ef3b615428b7b75f1a5
kubectl -n mcp-sankhya rollout status deploy/mcp-sankhya deploy/mcp-sankhya-admin
```

Os pods **reiniciam algumas vezes** até os hooks `db-provision` e `release` criarem os papéis e o esquema; isso é
esperado. Se um Job falhar, ele fica no namespace: `kubectl -n mcp-sankhya logs job/mcp-sankhya-release`.
Pontos que são suposição até este passo **(a verificar)**: uid 999 e raiz somente leitura do PostgreSQL, `hostssl` e o
certificado, a ordem dos hooks.

## 6. Primeiro usuário, perfil e token (pela CLI, sem a UI)

Os comandos rodam no pod da UI, que tem o `DATABASE_URL` do login `admin_app`. O token é impresso **uma vez**:
guarde-o num cofre de senhas, nunca num arquivo do repositório, chat ou ticket.

```bash
ADM="kubectl -n mcp-sankhya exec -i deploy/mcp-sankhya-admin -- node dist/cli/admin.js"
$ADM user-add --tenant <tenant-guid> --oid <oid-do-usuario> --upn <upn> --name "<nome>"      # imprime o id
echo '[{"tool":"sankhya_product_get","fields":["codProd","description"],"maxRecords":5}]' \
  | $ADM profile-save --name teste-produto --file /dev/stdin                                  # (a verificar: leitura do stdin)
$ADM assign --profile teste-produto --user <id-do-usuario>
$ADM token-create --user <id-do-usuario> --label "teste de integração" --days 30
```

O perfil só pode escolher colunas que a tool declara; as demais tools começam negadas. Anote os comandos de
`profile-save` e `assign` (sem o token) para reproduzir os perfis se o volume for perdido.

## 7. Verificar

```bash
kubectl -n mcp-sankhya port-forward svc/mcp-sankhya 18080:80 &     # loopback sempre é aceito no Host
curl -s -o /dev/null -w '%{http_code}\n' http://127.0.0.1:18080/healthz          # 200
curl -s -o /dev/null -w '%{http_code}\n' http://127.0.0.1:18080/readyz           # 200 só com o login do ERP funcionando
curl -s -o /dev/null -w '%{http_code}\n' -X POST http://127.0.0.1:18080/mcp      # 401, sem token
```

Com o token do passo 6, liste as tools e consulte um código real de produto com um cliente MCP (por exemplo o MCP
Inspector em modo CLI; confira as opções no `--help` da versão que usar). Esperado: só as tools e colunas do perfil;
`tools/list` sem as demais.

| Conferir | Esperado |
|---|---|
| `readyz` | 200; 503 aponta o login do ERP (veja `kubectl logs`, mensagem `sankhya login failed`) |
| `/mcp` sem token | 401 com `WWW-Authenticate: Bearer realm="mcp-sankhya"` |
| Produto real | resposta igual à do add-on, só com os campos do perfil |
| Fora do perfil | a tool não aparece e a chamada é recusada |
| Auditoria | uma linha `"stream":"audit"` por chamada, sem valor de filtro nem token (`kubectl logs deploy/mcp-sankhya \| grep '"stream":"audit"'`) |
| Rede | um pod sem permissão não alcança o banco; a UI não alcança o ERP |
| Segredos | nenhum `Secret` nos manifests renderizados do Git; `mcp-secrets` sem `DATABASE_URL` |

## 8. Desfazer e desligar

- Uma tool: `MCP_DISABLED_TOOLS` em `mcp.extraConfig` e `helm upgrade` (runbook [04](../runbooks/04-desligar-uma-tool.md)).
- Um usuário ou token: `user-disable` e `token-revoke` (runbook [03](../runbooks/03-revogacao-de-acesso.md)).
- Voltar a versão: `helm rollback mcp-sankhya <revisão> -n mcp-sankhya` (as migrações são só de acréscimo e **não** são desfeitas).
- Remover tudo: `helm uninstall mcp-sankhya -n mcp-sankhya`. Os Secrets do banco e o **volume ficam** (de propósito); para
  apagar de vez, remova o PVC e esses Secrets à mão. **Sem backup, apagar o PVC apaga perfis, atribuições e tokens.**

## 9. O que esta etapa não prova

Backup e restauração; carga (p95 ≤ 2,5 s); a UI com o login real do Entra; a sincronização do Entra; o `deploy.yml` e o
ARC; o comportamento com mais de uma réplica (limites e cache são por réplica); o `cosign verify` dentro do cluster.
Registre o resultado de cada passo (sem token, senha ou valor de filtro) para fechar a seção 3 do checklist.
