# 02 – Arquitetura

## Visão de componentes

```text
┌───────────────────────────── Clientes MCP ─────────────────────────────┐
│ Segundo cérebro (agente)   Claude / IDEs (Dev)   MCP Inspector (Dev)   │
└──────────────┬──────────────────────────────────────────────────────────┘
               │ HTTPS · MCP 2025-11-25 · Streamable HTTP (POST /mcp)
               │ Authorization: Bearer <access token, aud = https://mcp-sankhya.ayko…>
┌──────────────▼──────────────────────────────────────────────────────────┐
│ Borda: WAF / API Gateway (TLS 1.2+, limite de corpo, IP allowlist opc.) │
└──────────────┬──────────────────────────────────────────────────────────┘
┌──────────────▼──────────────── MCP Sankhya Gateway ─────────────────────┐
│ 1. Transport      Streamable HTTP stateless · checagem de Origin/Host    │
│ 2. AuthN          valida JWT (iss, aud, exp, nbf, assinatura via JWKS)   │
│ 3. AuthZ          escopo/perfil → tool; política de campos e PII         │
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
│ Key Vault   │          │ Observabilidade │     │ Sankhya OM / WildFly        │
│ API key,    │          │ (logs, traces,  │     │ /mge/service.sbr (login)    │
│ usuário téc.│          │  auditoria)     │     │ /aykoconnect/service.sbr    │
└─────────────┘          └─────────────────┘     └─────────────────────────────┘
               ┌──────────────────────┐
               │ IdP corporativo      │  Authorization Server OAuth 2.1
               │ (ex.: Entra ID)      │  (emite tokens com aud = MCP)
               └──────────────────────┘
```

## Fluxo de uma chamada de tool

1. O cliente envia `tools/call` em `POST /mcp` com o *bearer token*.
2. **AuthN**: o token é validado localmente (JWKS em cache). `aud` precisa ser
   exatamente o identificador deste servidor (RFC 8707); tokens emitidos para outras
   APIs são rejeitados com `401` e `WWW-Authenticate` apontando para o
   *Protected Resource Metadata* (RFC 9728).
3. **AuthZ**: o escopo exigido pela tool (ex.: `sankhya.parceiro.read`) precisa estar
   no token; o perfil de dados (`padrao`, `pessoas`, `financeiro`…) define campos e
   mascaramento. Sem permissão → erro de tool `ACESSO_NEGADO` (sem detalhes internos).
4. **Validação**: o Zod valida a entrada; regras de "ao menos um filtro", filtros
   mutuamente exclusivos e formatos (CNPJ/CPF com dígito verificador, e-mail) são
   checadas **antes** de qualquer I/O.
5. **Guardas**: rate limit por usuário e por cliente; bulkhead limita chamadas
   simultâneas ao Sankhya (ex.: 8 no total, 2 por usuário).
6. **Cache**: *hit* devolve imediatamente (somente tools marcadas como cacheáveis).
7. **Sankhya client**: obtém sessão válida do *session manager*, monta
   `serviceName` a partir de uma tabela fixa (nunca de entrada do usuário), envia o
   envelope, aplica timeout e, em falha transitória, um *retry* com *jitter*.
8. **Pós-processamento**: normaliza o `DynamicRecord`, aplica a *allowlist* de campos
   do perfil, mascara PII, remove segredos, limita registros e bytes, marca
   `truncated`.
9. **Resposta MCP**: `structuredContent` conforme `outputSchema` + um `content` texto
   curto (resumo legível) para clientes que não usam saída estruturada.
10. **Auditoria**: evento com `sub`, `client_id`, tool, hash dos filtros, nº de
    registros, bytes, latência, `cache_hit`, `trace_id`.

## Decisões de stack

| Camada | Escolha | Motivo |
|---|---|---|
| Linguagem/runtime | **TypeScript** (strict) em **Node.js 24 LTS** | SDK MCP de referência e mais maduro; tipagem de ponta a ponta com Zod ([ADR-0001](../adr/0001-stack-typescript.md)) |
| SDK MCP | `@modelcontextprotocol/sdk` 1.32.x (protocolo `2025-11-25`) | Oficial; suporta Streamable HTTP, `outputSchema`, `structuredContent`, auth helpers |
| HTTP server | Express 5 ou Fastify 5 (via adaptador do SDK) | Middleware de auth/CORS/limites maduros |
| Validação | Zod 4 | Gera JSON Schema para `inputSchema`/`outputSchema` |
| Cliente HTTP | `undici` (pool, timeouts por fase, keep-alive) | Controle fino de conexões com o WildFly |
| JWT | `jose` (JWKS remoto com cache) | Validação local, sem chamada ao IdP por requisição |
| Resiliência | `cockatiel` (retry, circuit breaker, bulkhead, timeout) | Políticas componíveis e testáveis |
| Rate limit / cache | Em memória no MVP; **Redis** quando houver >1 réplica | Limites e cache coerentes entre réplicas |
| Logs | `pino` com *redaction* | JSON estruturado, rápido, mascaramento por caminho |
| Telemetria | OpenTelemetry (traces, métricas) → OTLP | Padrão de mercado, neutro de fornecedor |
| Testes | Vitest, `undici` MockAgent/WireMock, MCP Inspector | Rápidos, mocks fiéis ao envelope Sankhya |
| Empacotamento | Imagem OCI *distroless*, usuário não-root, SBOM, assinatura | Superfície mínima e cadeia de suprimentos rastreável |
| Hospedagem | Azure Container Apps (ou AKS) em VNet com rota privada ao Sankhya | Alinhado ao Azure DevOps já usado pela Ayko |
| Segredos | Azure Key Vault via Managed Identity | Sem segredos em variáveis de pipeline ou imagem |

> Alternativa considerada: Java/Spring AI MCP (mesma linguagem do add-on). Rejeitada
> para o MVP por maturidade menor do SDK e ciclo de evolução do protocolo mais lento;
> reavaliar se o time preferir uma única stack.

## Estrutura de código proposta

```text
src/
  server.ts                 bootstrap, Streamable HTTP, health/readiness
  config/                   carga e validação (Zod) de env e da política de tools
  auth/
    protected-resource.ts   /.well-known/oauth-protected-resource (RFC 9728)
    verify-token.ts         jose + JWKS, aud/iss/exp, extração de escopos
    authorize.ts            escopo → tool, perfil de dados
  sankhya/
    client.ts               POST envelope, allowlist de serviceName, erros
    session-manager.ts      login single-flight, renovação, logout
    services.ts             tabela FIXA tool → "Ayko…SP.Get" (única fonte)
    errors.ts               mapeamento broker/add-on → erros de domínio
  tools/
    _framework.ts           defineTool(): schema, escopo, cache, projeção, auditoria
    parceiro.ts contato.ts produto.ts servico.ts contrato.ts oportunidade.ts
    nota.ts grupo-empresarial.ts vendedor.ts
    pessoas/ funcionario.ts hierarquia.ts lideranca.ts vinculo-pj.ts usuario.ts …
    integracao/ evento.ts
  data/
    normalize.ts            DynamicRecord → objeto de domínio (camelCase)
    project.ts              allowlist de campos por tool/perfil
    mask.ts                 CPF/CNPJ/e-mail/telefone
    sanitize.ts             remove segredos, controla tamanho de strings
  resilience/ policies.ts  timeout, retry, breaker, bulkhead
  cache/ cache.ts          memória | Redis
  telemetry/ otel.ts logger.ts audit.ts
  resources/ prompts/       glossário de domínio, prompts reutilizáveis
test/
  unit/ contract/ security/ evals/
```

### Contrato interno de uma tool

Cada tool é declarada uma única vez, de forma declarativa, e o *framework* aplica
autorização, validação, cache, projeção, mascaramento e auditoria. Esboço:

```ts
export const buscarParceiro = defineTool({
  name: "sankhya_parceiro_buscar",
  title: "Buscar parceiro (cliente/fornecedor)",
  description:
    "Busca um parceiro do Sankhya pelo código (codParc) ou CPF/CNPJ. " +
    "Use para identificar o cliente antes de consultar contratos ou contatos. " +
    "Não faz busca por nome.",
  scope: "sankhya.parceiro.read",
  service: "AykoPartnerProfileSP.Get",          // resolvido em services.ts
  sensitivity: "interno",
  cache: { ttlSeconds: 120 },
  input: z.object({
    codParc: z.number().int().positive().optional(),
    documento: cpfOuCnpj.optional(),
    incluirContatos: z.boolean().default(false),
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

Cada ambiente tem **IdP app registration**, **identificador de recurso (`aud`)**,
**cofre** e **usuário técnico Sankhya** próprios. Nenhuma credencial é compartilhada
entre ambientes.
