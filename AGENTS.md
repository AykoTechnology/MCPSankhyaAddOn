# AGENTS.md — MCPSankhyaAddOn

Guia para agentes de IA (Claude Code, Codex etc.) que trabalham neste repositório.

## O que é

Servidor MCP somente leitura sobre os services `Get` do add-on Ayko Connect
(`AykoTechnology/SankhyaAddOn`). Estado atual: **blueprint** em `docs/`. Leia
`README.md` e `docs/blueprint/` antes de propor código.

## Regras que não podem ser quebradas

1. Nunca adicionar chamada a `CreateEvent`, `UpdateEvent`, `DeleteEvent` ou qualquer
   service fora da *allowlist* em `src/sankhya/services.ts` (ADR-0003).
2. Nunca permitir que entrada de tool defina `serviceName`, URL, contexto ou `expand`
   livre.
3. Toda tool exige filtro identificador; nada de listagem do domínio (ADR-0005).
4. Nunca repassar o token do usuário ao Sankhya, nem retornar/logar `x-api-key`,
   `mgeSession`/`jsessionid`, senhas ou PII sem mascaramento.
5. Segredos só via cofre; nunca em código, `.env` versionado, testes ou docs.
6. Mudanças em `src/auth/**`, `src/sankhya/services.ts`, `src/data/sanitize.ts` e
   `config/tool-policy*.yaml` exigem testes de segurança atualizados.

## Fonte dos contratos

O contrato do add-on está em `SankhyaAddOn/docs/connect/openapi.yaml` e nos
`*LookupRequestDTO`. Ao mudar uma tool, atualize `docs/blueprint/04-catalogo-de-tools.md`,
os testes de contrato e o conjunto de evals.

## Idioma

Documentação e descrições de tools em português do Brasil.
