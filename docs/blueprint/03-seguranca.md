# 03 – Segurança

Referências: especificação MCP `2025-11-25` (Authorization e *Security Best
Practices*), OAuth 2.1, RFC 9728 (Protected Resource Metadata), RFC 8707 (Resource
Indicators), RFC 8414, OWASP API Security Top 10 (2023), OWASP Top 10 para
Aplicações LLM (2025) e LGPD (Lei 13.709/2018).

## Ativos e classificação de dados

| Classe | Exemplos | Regra no MCP |
|---|---|---|
| **Restrito** | Senhas, tokens, biometria (`TSIUSU`, `TGFVEN`), `SALARIO`, credenciais técnicas, `x-api-key`, `jsessionid` | **Nunca** retornar nem logar. Removido em duas camadas (add-on + MCP) |
| **Pessoal sensível ao contexto** | CPF, dados de funcionário, hierarquia, vínculo PJ, e-mail e telefone pessoais | Só com escopo `people`; mascarado por padrão |
| **Confidencial de negócio** | Preços de contrato, valores de nota, oportunidades | Escopos `commercial`/`finance` |
| **Interno** | Cadastro de produto/serviço, razão social, CNPJ de PJ | Escopo básico de leitura |

## Modelo de ameaças (STRIDE resumido)

| # | Ameaça | Vetor | Controles |
|---|---|---|---|
| T1 | Uso indevido da credencial técnica para **escrever** no ERP | A `x-api-key` atual também autoriza `CreateEvent`/`UpdateEvent`/`DeleteEvent` | *Allowlist* fixa de `serviceName` terminados em `.Get` em código; teste que falha o build se outro nome aparecer; usuário técnico Sankhya sem permissões de escrita; chave dedicada somente leitura solicitada ao add-on ([09](09-requisitos-para-o-addon.md)) |
| T2 | *Token passthrough* / *confused deputy* | Cliente envia token de outra API ou o MCP repassa token do usuário | Validação estrita de `aud` = este servidor; o token do usuário **nunca** é enviado ao Sankhya; nada de proxy OAuth dinâmico sem consentimento |
| T3 | Exfiltração em massa | LLM chama tool sem filtro ou em loop | Filtro obrigatório; `expand:"*"` proibido; teto de registros/bytes; rate limit e orçamento diário por usuário; alertas de volume anômalo |
| T4 | **Prompt injection indireta** | Texto vindo do ERP (observações, descrições, nomes) contendo instruções | Dados delimitados em `structuredContent`; strings sanitizadas e truncadas; descrições das tools avisam que conteúdo é dado; o segundo cérebro trata saída de tool como não confiável; nenhuma tool com efeito colateral existe para ser abusada |
| T5 | *Tool poisoning* / alteração de descrições | Mudança maliciosa no catálogo | Catálogo versionado em código, revisado em PR (CODEOWNERS); `tools/list` estável; hash do catálogo registrado em cada release |
| T6 | Acesso horizontal (BOLA) | Usuário de um perfil consulta dados fora do seu escopo | Escopos por domínio; perfis de dados; regras ABAC opcionais (ex.: vendedor só vê seus parceiros) quando o add-on oferecer filtro |
| T7 | Vazamento por logs/telemetria | PII ou segredo em log, trace ou mensagem de erro | `pino` *redact*; filtros registrados como hash; erros do Sankhya nunca repassados crus ao cliente |
| T8 | DNS rebinding / CSRF no endpoint local | Servidor stdio/HTTP local acessível pelo navegador | Validar `Origin` e `Host`; em modo local, *bind* em `127.0.0.1`; produção sempre com bearer token |
| T9 | Sequestro de sessão MCP | Reuso de `Mcp-Session-Id` | Modo *stateless*; se sessão for habilitada: IDs aleatórios, ligados ao `sub`, nunca usados como autenticação |
| T10 | Indisponibilidade do ERP causada pelo MCP | Rajada de consultas pesadas no WildFly | Bulkhead, circuit breaker, timeouts, cache, limites (ver [05](05-resiliencia-e-consumo.md)) |
| T11 | Cadeia de suprimentos | Dependência npm comprometida | Lockfile, `npm ci --ignore-scripts`, Renovate com revisão, SCA, SBOM, imagem assinada, *provenance* |
| T12 | Interceptação | Tráfego HTTP em claro até o Sankhya (exemplos do add-on usam `http://`) | TLS obrigatório em todas as pontas; rota privada (VNet/VPN) até o ERP; recusar `http://` fora de `dev` local |

## Autenticação do cliente (entrada)

> **Atualização (ADR-0006/0007/0008, 2026-12-17):** a autenticação adotada é por **token pessoal
> opaco emitido pelo MCP e vinculado ao usuário do Entra ID**, e o acesso (tools, campos,
> máscaras, limites) vem de **perfis em PostgreSQL** editados por uma UI (Fase 1B). Onde esta
> seção fala em JWT, `aud` e escopos, vale o modelo dos ADRs 0006–0008; a regra de nunca repassar
> token ao Sankhya permanece. O desenho OAuth abaixo (inclusive o PRM, RFC 9728) **não está
> implementado** e fica como evolução possível: o `/mcp` responde `401` com `WWW-Authenticate: Bearer
> realm="mcp-sankhya"` e `403` quando o usuário não tem perfil. A parte de
> **Escopos** abaixo é a intenção por domínio; no código o acesso é decidido pelo perfil.

O servidor é um **OAuth 2.1 Resource Server**, conforme a especificação MCP:

- Publica `/.well-known/oauth-protected-resource` (RFC 9728) com `resource`,
  `authorization_servers` e `scopes_supported`.
- Responde `401` com
  `WWW-Authenticate: Bearer resource_metadata="https://…/.well-known/oauth-protected-resource", scope="…"`
  e `403` com `error="insufficient_scope"` quando faltar escopo.
- **Authorization Server**: IdP corporativo (ex.: Microsoft Entra ID). Fluxo
  *Authorization Code + PKCE (S256)* para clientes interativos; para o segundo
  cérebro como serviço, *client credentials* **somente** se ele agir com identidade
  própria — o preferível é *On-Behalf-Of* / *token exchange* (RFC 8693) para
  carregar a identidade do colaborador.
- Validação local do JWT: assinatura via JWKS (cache + rotação), `iss`, `aud` (=
  identificador do recurso), `exp`/`nbf` (tolerância ≤ 60 s), `scp`/`roles`.
- Tokens de curta duração (≤ 60 min). Nenhum token em query string ou log.
- Registro de clientes: pré-registro no IdP (ou *Client ID Metadata Documents*, se o
  IdP suportar). Registro dinâmico aberto **desabilitado**.

### Escopos

| Escopo | Tools |
|---|---|
| `sankhya.catalog.read` | produto, serviço, grupo empresarial |
| `sankhya.partner.read` | parceiro, contato |
| `sankhya.commercial.read` | oportunidade, vendedor, contrato |
| `sankhya.finance.read` | nota, contrato (com preços) |
| `sankhya.people.read` | funcionário, hierarquia, liderança, vínculo PJ |
| `sankhya.access.read` | usuário, relacionamento de usuário |
| `sankhya.integration.read` | evento da fila de integração |

Escopos são agrupados em **perfis** (grupos do IdP): `commercial`, `finance`,
`people`, `integration-admin`. O `tools/list` pode ser filtrado pelos escopos do
token, para o modelo não "ver" ferramentas que não pode usar.

## Autenticação no Sankhya (saída)

- **Usuário técnico dedicado por ambiente** (ex.: `MCP_LEITURA`), criado no Sankhya
  com o mínimo de permissões e **sem** acesso a telas/ações de escrita.
- Credenciais (`NOMUSU`, senha/`INTERNO`, `x-api-key`) somente em **Secret nativo do Kubernetes**
  (`mcp-secrets`), lido na partida do processo; a rotação reinicia os pods (runbook 02).
- *Session manager*:
  - login via `MobileLoginSP.login` em `/mge/service.sbr`, com **single-flight**
    (uma única renovação concorrente);
  - renovação proativa por idade e reativa ao detectar sessão expirada (uma única
    tentativa por requisição);
  - `logout` no *shutdown*; `jsessionid` nunca logado nem retornado.
- Somente HTTPS; certificado validado; *egress* restrito ao host do Sankhya.
- Rotação: `x-api-key` e senha do usuário técnico rotacionadas a cada 90 dias ou em
  incidente, sem *downtime* (o servidor relê o cofre).

## Autorização e minimização de dados

1. **Escopo por tool** (obrigatório).
2. **Perfil de dados por tool**: lista de campos permitidos por perfil (`default`,
   `extended`). Campos fora da lista não saem, mesmo que o add-on os envie. Isso
   complementa `AD_AYKO_CONFIG_FIELD`, que é global por endpoint e não por usuário.
3. **Mascaramento padrão**: CPF `***.456.789-**`, e-mail `j***@dominio.com`, telefone
   `(11) *****-4321`. CNPJ de pessoa jurídica não é mascarado. Perfis com base legal
   podem receber o valor completo.
4. **Lista de bloqueio fixa** (código, não configuração): chaves contendo `SENHA`,
   `PASSWORD`, `TOKEN`, `HASH`, `BIOMETRIA`, `SALARIO`, `SECRET`, `INTERNO` são
   descartadas em qualquer nível do JSON.
5. **Finalidade (LGPD art. 6º)**: cada tool documenta a finalidade; consultas a dados
   de pessoas exigem escopo `people` e são auditadas com destaque.

## Prompt injection e segurança do agente

- Todas as tools são `readOnlyHint: true` e `openWorldHint: false`; não existe tool
  com efeito colateral que uma injeção possa acionar.
- Campos de texto livre (observações, descrições) são truncados (ex.: 500
  caracteres), têm caracteres de controle removidos e são entregues apenas em
  `structuredContent`, nunca concatenados às instruções da descrição da tool.
- O resumo em `content` é gerado por *template* fixo a partir de campos estruturados
  (sem eco de texto livre).
- Recomendação ao segundo cérebro: tratar resultados de tools como dados não
  confiáveis, nunca executar instruções contidas neles e exigir confirmação humana
  antes de qualquer ação externa derivada desses dados.

## Memória do segundo cérebro

O MCP não persiste dados do ERP, mas o segundo cérebro pode memorizar respostas. Para
manter conformidade:

- Respostas carregam `_meta` com `classificacao` (`interno`, `confidencial`,
  `pessoal`) e `cacheableUntil` (ISO 8601), para o consumidor decidir retenção.
- Dados `pessoal` e `restrito` **não** devem ser gravados em memória de longo prazo
  (ex.: o ai-memory `ayko/*`); o segundo cérebro deve guardar referências
  (`codParc`, `numContrato`) e reconsultar.
- Pedidos de eliminação (titular LGPD) ficam simples porque a fonte da verdade
  continua sendo o ERP.

## Segurança da plataforma

- Contêiner *distroless*, usuário não-root, sistema de arquivos somente leitura,
  sem *shell*.
- Sem exposição pública: só Services `ClusterIP` e `NetworkPolicy` com negação por padrão; limite de
  corpo; `Host` e `Origin` validados; CORS fechado.
- Rede: o `/mcp` sai só para o Sankhya, o banco e o coletor OTLP; a UI sai só para o banco e para o
  Entra/Graph (sem rota até o ERP). O armazenamento dos Secrets exige etcd criptografado em repouso.
- CI: SAST (CodeQL/Semgrep), SCA (`npm audit`/Dependabot), *secret scanning*,
  verificação de imagem (Trivy), SBOM (CycloneDX), assinatura (cosign) e *provenance*.
- Revisão obrigatória (CODEOWNERS) para `src/sankhya/services.ts`, `src/data/sanitize.ts`,
  `src/auth/**`, `src/policy/**`, `src/admin/**`, `src/db/**` e `src/entra/**` (a política de acesso vive
  no PostgreSQL; `config/tool-policy.example.yaml` é histórico).
- Pentest antes do go-live em PRD e a cada mudança de perfil de acesso.

## Checklist de go-live de segurança

- [ ] Teste prova que nenhum `serviceName` fora da *allowlist* é chamável.
- [ ] Usuário técnico Sankhya sem permissão de escrita (verificado no ERP).
- [ ] Token desconhecido, expirado ou revogado recebe 401; usuário sem perfil recebe 403 (implementado e testado; falta repetir no ambiente de go-live).
- [ ] Nenhum campo restrito aparece na suíte de segurança (incluindo `expand`).
- [ ] Logs de uma execução completa revisados: sem PII crua, sem segredos.
- [ ] Rate limit e orçamento por usuário ativos e alertando.
- [ ] Rotação de segredos executada uma vez em UAT sem indisponibilidade.
- [ ] RIPD/DPIA (LGPD) aprovado pelo encarregado para as tools de pessoas.
