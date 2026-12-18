# 02 – Arquitetura

> **Estado em 2026-12-18:** este documento é o **desenho original**. Onde ele diverge do código,
> valem os ADRs 0006–0009 e os documentos de status ([10](10-fase-0-status.md) a
> [13](13-fase-2-status.md)). As diferenças principais estão listadas logo abaixo.

**O que mudou na implementação**

| No desenho | Como ficou |
|---|---|
| AuthN por JWT do IdP, validado por JWKS | Token opaco `mcp_…` emitido pelo MCP e ligado ao usuário do Entra (ADR-0006); só o SHA-256 é gravado |
| AuthZ por escopo no token | Perfis em PostgreSQL (tools, campos, máscaras, limites), avaliados a cada chamada (ADR-0007) |
| Um processo | Dois processos e duas imagens: `/mcp` (plano de dados) e UI de gestão com a CLI (ADR-0008/0009) |
| Key Vault + Managed Identity | Secrets nativos do Kubernetes, um por processo (`deploy/k8s/README.md`) |
| Azure Container Apps ou AKS | Kubernetes interno, sem exposição pública (ADR-0009) |
| Express/Fastify, Redis | `node:http` puro; limites e cache em memória por réplica |
| WAF/API Gateway na borda | Não há borda pública; só Services `ClusterIP` e `NetworkPolicy` |

## Visão de componentes

```text
┌───────────────────────────── Clientes MCP ─────────────────────────────┐
│ Segundo cérebro (agente)   Claude / IDEs (Dev)   MCP Inspector (Dev)   │
└──────────────┬──────────────────────────────────────────────────────────┘
               │ MCP 2025-11-25 · Streamable HTTP (POST /mcp), rede interna
               │ Authorization: Bearer <token mcp_… emitido pelo MCP>
┌──────────────▼──────────────────────────────────────────────────────────┐
│ Borda: WAF / API Gateway (TLS 1.2+, limite de corpo, IP allowlist opc.) │
└──────────────┬──────────────────────────────────────────────────────────┘
┌──────────────▼──────────────── MCP Sankhya Gateway ─────────────────────┐
│ 1. Transport      Streamable HTTP stateless · checagem de Origin/Host    │
│ 2. AuthN          token opaco → SHA-256 → usuário ativo (cache de 15 s)  │
│ 3. AuthZ          perfis do usuário → tools, campos, máscaras, limites   │
│ 4. Tool layer     schemas Zod · filtros obrigatórios · normalização      │
│ 5. Guardas        rate limit (usuário/cliente) · bulkhead · orçamento    │
│ 6. Cache          TTL curto, chave = tool + filtros + perfil de dados    │
│ 7. Sankhya client allowlist *.Get · envelope · timeout · retry · breaker │
│ 8. Session mgr    MobileLoginSP.login single-flight · renovação · logout │
│ 9. Pós-processo   projeção de campos · mascaramento · truncamento        │
│ 10. Telemetria    OpenTelemetry (traces/métricas) · logs · auditoria     │
└──────┬──────────────────────────┬───────────────────────┬────────────────┘
       │ segredos (managed id.)   │ OTLP                  │ HTTPS (rede privada)
┌──────▼──────┐          ┌────────▼────────┐     ┌────────▼────────────────────┐
│ K8s Secrets │          │ Observabilidade │     │ Sankhya OM / WildFly        │
│ API key,    │          │ (logs, traces,  │     │ /mge/service.sbr (login)    │
│ usuário téc.│          │  auditoria)     │     │ /aykoconnect/service.sbr    │
└─────────────┘          └─────────────────┘     └─────────────────────────────┘
               ┌──────────────────────┐
               │ Entra ID             │  só para a UI de gestão (OIDC) e a
               │ (UI + sync Graph)    │  sincronização de usuários; não está no /mcp
               └──────────────────────┘
```

## Fluxo de uma chamada de tool

1. O cliente envia `tools/call` em `POST /mcp` com o *bearer token*.
2. **AuthN**: o token `mcp_…` é procurado pelo hash (cache de até 15 s, que é também o limite da
   latência de revogação) e precisa pertencer a um usuário ativo e não expirado. Sem token válido →
   `401` com `WWW-Authenticate: Bearer realm="mcp-sankhya"`. O *Protected Resource Metadata*
   (RFC 9728) e o registro dinâmico de clientes **não estão implementados**: o cliente recebe o token
   da UI de gestão e o configura à mão.
3. **AuthZ**: os perfis do usuário (direto ou por grupo do Entra) dizem quais tools, campos,
   máscaras e limite de registros valem; o mais restritivo prevalece. Sem permissão → erro de tool
   `ACCESS_DENIED` (sem detalhes internos) e a tool nem aparece em `tools/list`.
4. **Validação**: o Zod valida a entrada; regras de "ao menos um filtro", filtros
   mutuamente exclusivos e formatos (CNPJ/CPF com dígito verificador, e-mail) são
   checadas **antes** de qualquer I/O.
5. **Guardas**: rate limit por usuário (60/min e 5.000/dia, padrão), limite de chamadas
   simultâneas por usuário (4) e bulkhead global ao Sankhya (8). Detalhes em [05](05-resiliencia-e-consumo.md).
6. **Cache**: *hit* devolve imediatamente (somente tools marcadas como cacheáveis).
7. **Sankhya client**: obtém sessão válida do *session manager*, monta
   `serviceName` a partir de uma tabela fixa (nunca de entrada do usuário), envia o
   envelope, aplica timeout e, em falha transitória, um *retry* com *jitter*.
8. **Pós-processamento**: normaliza o `DynamicRecord`, aplica a *allowlist* de campos
   do perfil, mascara PII, remove segredos, limita registros e bytes, marca
   `truncated`.
9. **Resposta MCP**: `structuredContent` conforme `outputSchema` + um `content` texto
   curto (resumo legível) para clientes que não usam saída estruturada.
10. **Auditoria**: evento com `actor`, tool, HMAC dos filtros identificadores, nº de
    registros, bytes, latência, `cacheHit`, `traceId`.

## Decisões de stack

| Camada | Escolha | Motivo |
|---|---|---|
| Linguagem/runtime | **TypeScript** (strict) em **Node.js 22+ (LTS)** | SDK MCP de referência e mais maduro; tipagem de ponta a ponta com Zod ([ADR-0001](../adr/0001-stack-typescript.md)) |
| SDK MCP | `@modelcontextprotocol/sdk` 1.32.x (protocolo `2025-11-25`) | Oficial; suporta Streamable HTTP, `outputSchema`, `structuredContent`, auth helpers |
| HTTP server | `node:http` com o transporte do SDK | Superfície mínima; checagem de `Host`/`Origin`, limite de corpo e cabeçalhos próprios |
| Validação | Zod 4 | Gera JSON Schema para `inputSchema`/`outputSchema` |
| Cliente HTTP | `undici` (pool, timeouts por fase, keep-alive) | Controle fino de conexões com o WildFly |
| OIDC (só na UI) | `jose` (JWKS remoto com cache) | Verificação do `id_token` do Entra no login da UI; o `/mcp` não usa JWT |
| Resiliência | `cockatiel` (retry, circuit breaker, bulkhead, timeout) | Políticas componíveis e testáveis |
| Rate limit / cache | Em memória, por réplica (Redis fica para quando houver necessidade de limite global) | Com N réplicas o limite efetivo é N vezes maior |
| Banco | PostgreSQL (`pg`; PGlite em dev e testes) | Usuários, perfis, tokens, sessões da UI e auditoria administrativa (ADR-0007), um login por processo |
| Logs | `pino` com *redaction* | JSON estruturado, rápido, mascaramento por caminho |
| Telemetria | OpenTelemetry (traces, métricas) → OTLP | Padrão de mercado, neutro de fornecedor |
| Testes | Vitest, `undici` MockAgent/WireMock, MCP Inspector | Rápidos, mocks fiéis ao envelope Sankhya |
| Empacotamento | Imagem OCI *distroless*, usuário não-root, SBOM, assinatura | Superfície mínima e cadeia de suprimentos rastreável |
| Hospedagem | Kubernetes interno, sem exposição pública, com rota até o Sankhya (`deploy/k8s`) | Decisão do projeto (ADR-0009) |
| Segredos | Secrets nativos do Kubernetes, um por processo, criados fora do Git | Sem segredos em variáveis de pipeline ou imagem; exige etcd criptografado em repouso |

> Alternativa considerada: Java/Spring AI MCP (mesma linguagem do add-on). Rejeitada
> para o MVP por maturidade menor do SDK e ciclo de evolução do protocolo mais lento;
> reavaliar se o time preferir uma única stack.

## Estrutura de código

```text
src/
  server.ts app.ts           composição (createMcpServer, createApp)
  http.ts stdio.ts           transportes: Streamable HTTP (healthz/readyz/PRM) e stdio (só dev)
  config/env.ts              carga e validação (Zod) das variáveis de ambiente
  auth/                      tokens mcp_… (emissão, hash, verificação, cache de 15 s)
  policy/                    perfis → grants, mescla (mais restritivo), sensibilidade/aprovação
  db/                        porta Db (pg/PGlite), migrações append-only, papéis (access.ts)
  sankhya/                   client, login, session-manager, envelope, http, services (allowlist), errors
  tools/                     framework.ts (pipeline único) + uma tool por domínio da Onda 1
  data/sanitize.ts           texto limpo, remoção de credenciais, conversões
  guards/                    limites por usuário, cache com single-flight
  resources/                 glossário, fields/{tool}, prompt customer_360
  telemetry/                 logger (redação), audit (arquivo/stdout), OpenTelemetry
  entra/                     config, diretório (Graph), sincronização (roda na UI)
  admin/service.ts           AdminService: único caminho de escrita de política (UI e CLI)
  admin/ui/                  UI de gestão (processo separado)
  cli/admin.ts               comandos de administração e de banco (imagem admin)
test/  unit/ security/ fixtures/      scripts/ e2e/ release/ k8s/      deploy/ k8s/ db/ observability/
docs/  blueprint/ adr/ runbooks/ testing/      evals/wave1.json
```

### Contrato interno de uma tool

Cada tool é declarada uma única vez, de forma declarativa, e o *framework* aplica
autorização, validação, cache, projeção, mascaramento e auditoria. O esboço abaixo é o desenho
original; a forma real (`ToolDefinition` em `src/tools/framework.ts`, por exemplo
`src/tools/partner.ts`) usa `filters`, `project`, `item`, `sources`, `cacheTtlMs` e `maxRecords`, e não
tem `scope`:

```ts
export const buscarParceiro = defineTool({
  name: "sankhya_partner_get",
  title: "Buscar parceiro (cliente/fornecedor)",
  description:
    "Busca um parceiro do Sankhya pelo código (codParc) ou CPF/CNPJ. " +
    "Use para identificar o cliente antes de consultar contratos ou contatos. " +
    "Não faz busca por nome.",
  scope: "sankhya.partner.read",
  service: "AykoPartnerProfileSP.Get",          // resolvido em services.ts
  sensitivity: "interno",
  cache: { ttlSeconds: 120 },
  input: z.object({
    codParc: z.number().int().positive().optional(),
    documento: cpfOuCnpj.optional(),
    includeContacts: z.boolean().default(false),
  }).refine(exatamenteUm(["codParc", "documento"])),
  toRequest: (i) => ({ codParc: i.codParc, document: i.documento }),
  output: parceiroSchema,                        // vira outputSchema
  fields: { padrao: ["CODPARC", "NOMEPARC", "RAZAOSOCIAL", "CGC_CPF", "ATIVO", …] },
  maxRecords: 5,
  annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
});
```

## Modo de sessão MCP

- **Stateless** (`sessionIdGenerator: undefined`): cada `POST /mcp` é independente.
  Facilita escalar horizontalmente sem *sticky session* e elimina o risco de
  sequestro de `Mcp-Session-Id`. Não usamos notificações servidor→cliente no MVP.
- Se no futuro houver streaming de progresso (consultas longas), habilitar sessão com
  IDs aleatórios criptograficamente seguros, ligados ao `sub` do token, e Redis como
  *event store*.

## Ambientes

| Ambiente MCP | Sankhya alvo | Dados | Clientes |
|---|---|---|---|
| `dev` | Dev (branch `dev` do add-on) | Teste | Desenvolvedores, Inspector |
| `uat` | Uat | Mascarados/teste | Segundo cérebro em homologação |
| `prd` | Prd | Reais | Segundo cérebro e clientes aprovados |

Cada ambiente tem **registro de app no Entra** (para a UI), **banco**, **Secrets** e **usuário
técnico Sankhya** próprios. Nenhuma credencial é compartilhada entre ambientes.
