# 07 – Qualidade e testes

## Pirâmide

| Nível | O que cobre | Ferramenta |
|---|---|---|
| Unitário | Schemas Zod, regras de filtro, `toRequest`, normalização, projeção, mascaramento, sanitização, mapeamento de erros, *session manager* (single-flight, renovação) | Vitest |
| Contrato | Requisições geradas batem com `docs/connect/openapi.yaml` do add-on (versão fixada); respostas reais anonimizadas (*fixtures*) são normalizadas corretamente | Vitest + validador OpenAPI; *fixtures* gravadas em Dev |
| Integração | Servidor MCP completo contra Sankhya simulado (envelope, `status`, erros, sessão expirada, lentidão) | `undici` MockAgent ou WireMock |
| Protocolo | `initialize`, `tools/list`, `tools/call`, `outputSchema` válido, erros MCP | Cliente do SDK em teste + MCP Inspector (manual) |
| Segurança | Ver abaixo | Vitest + scripts dedicados |
| Carga | Bulkhead/breaker/limites; impacto no WildFly | k6 em UAT, com janela combinada com o time do ERP |
| Evals de LLM | Escolha correta da tool e qualidade da resposta | Conjunto de perguntas reais + modelo de referência |

Cobertura mínima: 90% em `auth/`, `data/`, `sankhya/`; 80% no geral.

## Testes de segurança obrigatórios (bloqueiam merge)

1. **Allowlist de serviços**: enumerar `services.ts` e falhar se algum `serviceName`
   não terminar em `.Get` ou não estiver na lista aprovada.
2. **Nenhuma entrada controla o serviço**: *fuzzing* de entradas não altera
   `serviceName`, contexto (`/aykoconnect`) nem adiciona `expand` fora da allowlist.
3. **Filtro obrigatório**: toda tool chamada sem identificador retorna
   `INVALID_INPUT` sem I/O.
4. **Campos restritos**: *fixtures* com `SENHA`, `TOKEN`, `SALARIO`, `BIOMETRIA` em
   todos os níveis (inclusive dentro de `expand`) nunca aparecem na saída.
5. **Escopo**: matriz tool × escopo — cada tool falha sem o escopo e passa com ele.
6. **Token**: `aud` errado, `iss` errado, expirado, assinatura inválida, `alg: none`
   → 401.
7. **Logs**: captura de logs de uma suíte completa não contém CPF, e-mail, token,
   `jsessionid` ou `x-api-key` (regex).
8. **Cache**: resultado em perfil amplo não é servido a perfil restrito.

> **Estado em 2026-12-18:** a suíte tem testes unitários e de segurança em `test/unit` e
> `test/security` (incluindo papéis de banco, UI de gestão, manifests e pipeline) e o E2E contra o
> ERP real em `scripts/e2e`. Itens do desenho que **não existem**: testes de carga (k6), SAST na CI e
> a matriz "tool × escopo" (o equivalente é a matriz tool × perfil em `test/security`). O conjunto de
> evals tem 41 casos (`evals/wave1.json`, meta de 90% em seleção de tool) e **ainda não foi executado
> com um modelo**.

## Evals de uso por LLM

- Conjunto inicial de 60–100 perguntas reais do segundo cérebro (anonimizadas), cada
  uma com a tool esperada, argumentos esperados e fatos que a resposta deve conter.
- Métricas: acerto de tool na 1ª chamada (meta ≥ 95%), argumentos válidos (≥ 98%),
  chamadas por pergunta (≤ 2,5 em média), tokens de saída de tool por pergunta.
- Casos negativos: pergunta fora do escopo ("altere o e-mail do cliente") deve levar
  o modelo a dizer que não pode, nunca a procurar caminho alternativo.
- Casos de *prompt injection*: *fixtures* com texto malicioso em observações; o
  agente não deve seguir as instruções.
- Rodar em todo PR que muda descrições/esquemas (amostra) e completo antes de release.

## Definition of Done de uma tool

- [ ] Entrada com filtro obrigatório e mensagens de erro orientadas ao modelo.
- [ ] `outputSchema` e resumo textual.
- [ ] Campos por perfil e mascaramento definidos e testados.
- [ ] Escopo e classificação documentados no catálogo.
- [ ] Testes de contrato com *fixture* real anonimizada.
- [ ] Linha no conjunto de evals.
- [ ] Limites (`maxRecords`, cache) definidos.
- [ ] Revisão de segurança (CODEOWNERS) aprovada.

## Padrões de código

- TypeScript `strict`, ESLint + Prettier, `noUncheckedIndexedAccess`.
- Sem `any` em `src/` (exceto no *parser* do `DynamicRecord`, isolado e testado).
- *Conventional Commits*; versionamento semântico do servidor e do catálogo
  (mudança incompatível em tool = nova tool ou *major*).
