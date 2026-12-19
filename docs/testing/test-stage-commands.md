# Comandos da implantação da etapa de testes (do zero)

Sequência completa para criar tudo no cluster, com nomes sugeridos. Complementa o
[roteiro de instalação](test-stage-install.md) (o que cada passo significa e o que ele não prova).

> **Estado:** nenhum destes comandos foi executado contra um cluster. Foram escritos a partir do chart e da CLI do
> repositório, e a geração do arquivo de valores foi testada (incluindo `helm template` com as validações do chart).
> O que depende do seu cluster está marcado **(a verificar)**.
>
> **Regras:** nenhum segredo vai para o repositório (ele é público), para o chat ou para um ticket. Os arquivos com
> segredo ficam numa pasta sua, `chmod 600`, e são apagados depois do passo 5. O arquivo de valores também fica fora
> do repositório: ele traz a sua topologia interna.

## 0. Nomes e variáveis (edite este bloco)

Fixos pelo chart, não mude: namespace e release `mcp-sankhya`, Secrets `mcp-secrets` e `admin-secrets`, Services
`mcp-sankhya` e `mcp-sankhya-admin` (porta 80).

```bash
# --- pasta privada, fora do repositório ---------------------------------------------------------
export WORK="$HOME/mcp-deploy"                    # sugestão; só você lê
umask 077 && mkdir -p "$WORK" && chmod 700 "$WORK"

# --- ERP (proxy reverso com o certificado do AD CS) ---------------------------------------------
export ERP_BASE_URL="https://erp.app.ayko.local"  # nome coberto pelo wildcard *.app.ayko.local, nunca o IP
export ERP_PROXY_CIDR="10.0.0.20/32"              # IP do PROXY que os pods alcançam (não o do Wildfly)
export ERP_PROXY_PORT="443"
export ERP_CA_CONFIGMAP="erp-ca"                  # ConfigMap com a raiz do AD CS (passo 3)
# só se o proxy publicar o ERP sob um prefixo de caminho (o código descarta o prefixo da URL base):
# export ERP_LOGIN_PATH="/prefixo/mge/service.sbr"          # só o caminho: sem consulta e sem host
# export ERP_ADDON_PATH="/prefixo/aykoconnect/service.sbr"  # padrão sem prefixo: /aykoconnect/service.sbr

# --- UI de gestão e Entra -----------------------------------------------------------------------
export ADMIN_PUBLIC_URL="https://mcp-admin.app.ayko.local"   # https, sem caminho; é o redirect do app do Entra
export ENTRA_TENANT_ID="00000000-0000-0000-0000-000000000000"
export GRAPH_EGRESS="10.0.0.30/32:443"           # proxy de saída da UI até o Entra, no formato cidr[:porta]; vazio = login e sync falham

# --- cluster ------------------------------------------------------------------------------------
export SECRET_OPERATORS_GROUPS="mcp-sankhya-secret-operators"   # grupo que pode girar os Secrets
export STORAGE_CLASS=""                           # vazio = a StorageClass padrão do cluster
export INGRESS_CLASS="nginx"                      # só para o exemplo do passo 8 (a verificar)

# --- imagens: digests da execução de release que você quer instalar (veja o roteiro, seção 1) ----
export MCP_IMAGE_DIGEST="sha256:829382cb8dfd449e59591ea7bd747342561f4a6092326037b23cd2b796fe1945"
export ADMIN_IMAGE_DIGEST="sha256:413d0cc07bd2fe55a0b148af0c76d887841e010990646ef3b615428b7b75f1a5"

# --- usuário e perfil de teste (passo 9) --------------------------------------------------------
export TEST_UPN="fulano@empresa.com.br"           # troque: o usuário que vai consultar
export TEST_OID="00000000-0000-0000-0000-000000000000"       # object id dele no Entra
export TEST_NAME="Fulano de Tal"
export TEST_PROFILE="teste-produto"
```

Rode todos os blocos seguintes **na mesma sessão do shell**, na raiz de um clone do repositório
(`git clone https://github.com/AykoTechnology/MCPSankhyaAddOn && cd MCPSankhyaAddOn`; Node 22 para os scripts).

## 1. Antes de tudo (confira o ambiente)

```bash
kubectl config current-context                 # confirme que é o cluster certo
kubectl get storageclass                       # precisa de uma marcada "(default)" ou defina STORAGE_CLASS
helm version --short                           # 3.16 ou mais novo
node --version                                 # 22
```

Assinatura das duas imagens (na sua máquina, com o `cosign` instalado; a identidade é o workflow deste repositório):

```bash
for img in mcp admin; do
  d=$([ "$img" = mcp ] && echo "$MCP_IMAGE_DIGEST" || echo "$ADMIN_IMAGE_DIGEST")
  cosign verify "ghcr.io/aykotechnology/mcpsankhyaaddon/$img@$d" \
    --certificate-oidc-issuer https://token.actions.githubusercontent.com \
    --certificate-identity-regexp '^https://github\.com/AykoTechnology/MCPSankhyaAddOn/\.github/workflows/image\.yml@' >/dev/null \
    && echo "$img: assinatura válida"
done
```

(a verificar: a identidade exata depende de como a pipeline assinou; o runbook [07](../runbooks/07-deploy-e-migracoes.md) tem o
comando de referência. Se a verificação falhar, **não instale**.)

DNS e TLS do ERP **a partir de um pod fora do namespace `mcp-sankhya`** (dentro dele a `NetworkPolicy` nega a saída):

```bash
kubectl run erp-check --rm -it --restart=Never --image=public.ecr.aws/docker/library/alpine:3.20 -- \
  sh -c 'apk add -q openssl bind-tools >/dev/null && nslookup erp.app.ayko.local && \
         echo | openssl s_client -connect erp.app.ayko.local:443 -servername erp.app.ayko.local 2>/dev/null | grep -E "subject=|issuer="'
```

Se o nome não resolver, o CoreDNS precisa de um `forward` da zona `app.ayko.local` para o DNS do AD (a verificar com
quem administra o cluster). O emissor mostrado deve ser a CA do AD CS.

## 2. Namespace

```bash
kubectl apply -f deploy/arc/namespace.yaml      # Pod Security "restricted"
```

## 3. CA interna do ERP (ConfigMap)

Exporte do AD CS a **raiz** (e as intermediárias, se houver) em Base-64 `.cer`: só certificados, **nunca** a chave
privada. Junte tudo num arquivo PEM (`cat raiz.cer intermediaria.cer > "$WORK/erp-ca.crt"`) e crie o ConfigMap **antes** do
`helm install` (sem ele o pod fica em `ContainerCreating`):

```bash
grep -c "BEGIN CERTIFICATE" "$WORK/erp-ca.crt"                       # quantos certificados (máximo 10)
grep -c "PRIVATE KEY" "$WORK/erp-ca.crt"                             # tem de ser 0
kubectl -n mcp-sankhya create configmap "$ERP_CA_CONFIGMAP" --from-file=ca.crt="$WORK/erp-ca.crt"
```

## 4. Quem acessa (rótulos dos namespaces dos clientes)

As `NetworkPolicy` do chart só deixam entrar quem vem de um namespace rotulado. Ponha o rótulo no namespace do
cliente do `/mcp` (o segundo cérebro) e no namespace do controlador de Ingress que publica a UI:

```bash
kubectl label namespace <namespace-do-cliente-mcp>   mcp-sankhya/access=true
kubectl label namespace <namespace-do-ingress-da-ui> mcp-sankhya/admin-access=true
```

## 5. Secrets (um por processo, criados à mão)

Os valores são pedidos no terminal (`read -s`: não aparecem na tela nem ficam no histórico) e gravados em arquivos
`chmod 600`. **Não** coloque `DATABASE_URL`: o chart gera as senhas do banco.

```bash
cat > "$WORK/mcp.env.sh" <<'EOF'
read -r  -p "SANKHYA_USER (usuário técnico somente leitura): " SANKHYA_USER
read -rs -p "SANKHYA_PASSWORD: " SANKHYA_PASSWORD; echo
read -rs -p "AYKO_API_KEY: " AYKO_API_KEY; echo
AUDIT_HMAC_KEY="$(openssl rand -hex 32)"           # novo e fixo: guarde-o, ele não pode mudar depois
umask 077
printf 'SANKHYA_USER=%s\nSANKHYA_PASSWORD=%s\nAYKO_API_KEY=%s\nAUDIT_HMAC_KEY=%s\n' \
  "$SANKHYA_USER" "$SANKHYA_PASSWORD" "$AYKO_API_KEY" "$AUDIT_HMAC_KEY" > "$WORK/mcp.env"
EOF
bash "$WORK/mcp.env.sh" && rm -f "$WORK/mcp.env.sh"

cat > "$WORK/admin.env.sh" <<'EOF'
read -r  -p "ADMIN_OIDC_CLIENT_ID (app do Entra da UI): " ADMIN_OIDC_CLIENT_ID
read -rs -p "ADMIN_OIDC_CLIENT_SECRET: " ADMIN_OIDC_CLIENT_SECRET; echo
read -r  -p "ADMIN_OIDS (object ids dos administradores, separados por vírgula): " ADMIN_OIDS
read -r  -p "ENTRA_CLIENT_ID da sincronização (vazio = não sincronizar): " ENTRA_CLIENT_ID
umask 077
{ printf 'ADMIN_OIDC_CLIENT_ID=%s\nADMIN_OIDC_CLIENT_SECRET=%s\nADMIN_OIDS=%s\n' \
    "$ADMIN_OIDC_CLIENT_ID" "$ADMIN_OIDC_CLIENT_SECRET" "$ADMIN_OIDS"
  if [ -n "$ENTRA_CLIENT_ID" ]; then
    read -rs -p "ENTRA_CLIENT_SECRET: " ENTRA_CLIENT_SECRET; echo >&2
    read -r  -p "ENTRA_GROUP_IDS (grupos a sincronizar, separados por vírgula): " ENTRA_GROUP_IDS
    printf 'ENTRA_TENANT_ID=%s\nENTRA_CLIENT_ID=%s\nENTRA_CLIENT_SECRET=%s\nENTRA_GROUP_IDS=%s\n' \
      "$ENTRA_TENANT_ID" "$ENTRA_CLIENT_ID" "$ENTRA_CLIENT_SECRET" "$ENTRA_GROUP_IDS"
  fi; } > "$WORK/admin.env"
EOF
bash "$WORK/admin.env.sh" && rm -f "$WORK/admin.env.sh"
```

Confira a forma (imprime só nomes de chave, nunca valores), crie os Secrets e apague os arquivos:

```bash
node scripts/k8s/check-secret-env.mjs --chart mcp   "$WORK/mcp.env"
node scripts/k8s/check-secret-env.mjs --chart admin "$WORK/admin.env"
kubectl -n mcp-sankhya create secret generic mcp-secrets   --from-env-file="$WORK/mcp.env"   --dry-run=client -o yaml | kubectl apply -f -
kubectl -n mcp-sankhya create secret generic admin-secrets --from-env-file="$WORK/admin.env" --dry-run=client -o yaml | kubectl apply -f -
shred -u "$WORK/mcp.env" "$WORK/admin.env"
kubectl -n mcp-sankhya get secret mcp-secrets admin-secrets          # só os nomes e a quantidade de chaves
```

Se o `read` pedir `ENTRA_CLIENT_ID` e você não quiser a sincronização agora, deixe vazio: a UI funciona e os usuários
são criados pela CLI (passo 9). A `AUDIT_HMAC_KEY` fica só no Secret: para girar, veja o runbook
[02](../runbooks/02-rotacao-de-credenciais.md).

## 6. Arquivo de valores (gerado das variáveis do passo 0)

```bash
node scripts/k8s/render-test-values.mjs "$WORK/values-teste.yaml"
cat "$WORK/values-teste.yaml"          # só URLs, CIDRs, tenant e digests: nenhuma credencial
```

O script recusa um destino dentro do repositório, valida cada valor (nomeando a variável, nunca o valor) e grava o
arquivo só para você (`600`). Antes de instalar, o chart ainda valida o resultado (o `--kube-version` é só para o modo offline do `helm template`, que
assume Kubernetes 1.20 e o chart exige 1.27 ou mais):

```bash
helm template mcp-sankhya deploy/helm/mcp-sankhya -n mcp-sankhya --kube-version 1.30.0 \
  -f "$WORK/values-teste.yaml" > /dev/null && echo "valores aceitos"
```

(Não aplique a saída de `helm template`: ela traz senhas descartáveis.)

## 7. Instalar (primeira vez: sem `--wait`)

```bash
helm upgrade --install mcp-sankhya deploy/helm/mcp-sankhya -n mcp-sankhya -f "$WORK/values-teste.yaml"
kubectl -n mcp-sankhya get pods -w                                    # Ctrl+C quando estabilizar
kubectl -n mcp-sankhya rollout status deploy/mcp-sankhya deploy/mcp-sankhya-admin
```

Os pods **reiniciam algumas vezes** até os hooks `db-provision` e `release` criarem papéis e esquema; é esperado. Se um
Job falhar, ele fica no namespace:

```bash
kubectl -n mcp-sankhya get jobs
kubectl -n mcp-sankhya logs job/mcp-sankhya-release          # nunca imprime senha; erros nomeiam a variável
kubectl -n mcp-sankhya describe pod -l app.kubernetes.io/name=mcp-sankhya | tail -30
```

Suposições só confirmadas aqui **(a verificar)**: uid 999 e raiz somente leitura do PostgreSQL, `hostssl` e certificado,
a ordem dos hooks, a StorageClass.

## 8. Publicar a UI (fora do chart)

O chart não cria Ingress. A UI só funciona com `https` e o nome de `ADMIN_PUBLIC_URL`. Exemplo para um controlador
NGINX com certificado wildcard padrão **(a verificar: depende da sua plataforma)**; o Ingress fica no namespace do Service:

```bash
kubectl -n mcp-sankhya apply -f - <<EOF
apiVersion: networking.k8s.io/v1
kind: Ingress
metadata:
  name: mcp-sankhya-admin
spec:
  ingressClassName: ${INGRESS_CLASS}
  tls:
    - hosts: ["${ADMIN_PUBLIC_URL#https://}"]      # sem secretName = certificado padrão do controlador
  rules:
    - host: "${ADMIN_PUBLIC_URL#https://}"
      http:
        paths:
          - { path: /, pathType: Prefix, backend: { service: { name: mcp-sankhya-admin, port: { number: 80 } } } }
EOF
```

Conferências: o DNS de `ADMIN_PUBLIC_URL` aponta para o controlador; o namespace do controlador tem o rótulo
`mcp-sankhya/admin-access=true` (passo 4); o `redirect URI` do app do Entra é `${ADMIN_PUBLIC_URL}/auth/callback`. Se o
`GRAPH_EGRESS` ficou vazio, o login da UI e a sincronização falham fechados (o `/mcp` não é afetado).

## 9. Primeiro usuário, perfil e token (pela CLI)

Roda no pod da UI, que tem o login `admin_app`. O token é impresso **uma vez**: guarde-o num cofre de senhas, não num
arquivo do repositório, chat ou ticket.

```bash
ADM() { kubectl -n mcp-sankhya exec -i deploy/mcp-sankhya-admin -- node dist/cli/admin.js "$@"; }

ADM user-add --tenant "$ENTRA_TENANT_ID" --oid "$TEST_OID" --upn "$TEST_UPN" --name "$TEST_NAME"   # imprime o id
export TEST_USER_ID="<id impresso acima>"

printf '%s' '[{"tool":"sankhya_product_get","fields":["codProd","description"],"maxRecords":5}]' > "$WORK/perfil-teste.json"
```

O pod tem raiz somente leitura e a imagem é distroless (sem `tar`), então **não use `kubectl cp`**: passe o JSON pela
entrada padrão. A CLI lê o arquivo com `readFileSync`, e `/dev/stdin` deve funcionar com `exec -i` **(a verificar; se não
funcionar, crie o perfil pela UI, que grava o mesmo)**:

```bash
cat "$WORK/perfil-teste.json" | ADM profile-save --name "$TEST_PROFILE" --description "teste de integração" --file /dev/stdin
ADM assign --profile "$TEST_PROFILE" --user "$TEST_USER_ID"
ADM token-create --user "$TEST_USER_ID" --label "teste de integração" --days 30
rm -f "$WORK/perfil-teste.json"
```

O perfil só escolhe colunas que a tool declara; as demais tools ficam negadas. Anote `profile-save` e `assign` (sem o
token) para refazer os perfis se o volume for perdido (o backup ainda está pendente, sem bloquear esta etapa).

## 10. Verificar

```bash
kubectl -n mcp-sankhya port-forward svc/mcp-sankhya 18080:80 &  PF=$!
curl -s -o /dev/null -w '%{http_code}\n' http://127.0.0.1:18080/healthz          # 200
curl -s -o /dev/null -w '%{http_code}\n' http://127.0.0.1:18080/readyz           # 200 só com o login do ERP funcionando
curl -s -o /dev/null -w '%{http_code}\n' -X POST http://127.0.0.1:18080/mcp      # 401, sem token
kill $PF
```

Depois, com o token do passo 9, liste as tools e consulte um produto real com um cliente MCP. A tabela de
conferências está no [roteiro, seção 7](test-stage-install.md). Um `readyz` 503 aponta o login do ERP:

```bash
kubectl -n mcp-sankhya logs deploy/mcp-sankhya --tail=50 | grep -E 'sankhya login failed|certificate|ECONN|ENOTFOUND'
```

## 11. Atualizar, desfazer, remover

```bash
# nova versão: troque os dois digests no passo 0, rode o passo 6 de novo e então
helm upgrade mcp-sankhya deploy/helm/mcp-sankhya -n mcp-sankhya -f "$WORK/values-teste.yaml" --wait
# trocou o ConfigMap da CA ou um Secret: as variáveis e o arquivo são lidos só na partida
kubectl -n mcp-sankhya rollout restart deploy/mcp-sankhya deploy/mcp-sankhya-admin
helm rollback mcp-sankhya <revisão> -n mcp-sankhya       # as migrações são só de acréscimo e não são desfeitas
helm uninstall mcp-sankhya -n mcp-sankhya                # o volume e os Secrets do banco ficam, de propósito
```

Para apagar de vez: `kubectl -n mcp-sankhya get pvc` e `delete pvc <nome>` do volume do PostgreSQL, mais os Secrets do
banco. **Sem backup, isso apaga perfis, atribuições e tokens.**
