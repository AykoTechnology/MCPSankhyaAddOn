# Fase 1B — status (UI de gestão)

Branch `claude/phase-1b-admin-ui`. Decisão: ADR-0008.

## Fatia 1 — login e base da UI (somente leitura)
- Processo próprio (`node dist/admin/ui/main.js`, `npm run dev:admin`), com a configuração em
  `config/.env.admin-ui.example`. Não usa credenciais do Sankhya.
- **Rotas:** `/` (visão geral: usuários, perfis, tokens ativos), `/users`, `/profiles`,
  `/auth/login`, `/auth/callback`, `/auth/logout` (POST), `/healthz`, `/assets/admin.css`.
- **Login** com OIDC + PKCE (Entra ID), `id_token` verificado, autorização por `ADMIN_OIDS` /
  `ADMIN_GROUP_IDS`, sessão no banco com só o hash do cookie, expiração por ociosidade e por tempo
  absoluto, CSRF (token + `Origin`), cabeçalhos de segurança e escape de toda saída dinâmica.
- **Emissor de teste local:** `scripts/dev-oidc.mjs` (só dev e testes; entra sem senha).
- **Migração `003_admin_ui_sessions`** (`admin_login_states`, `admin_sessions`).
- **Testes** (`test/security/admin-ui.test.ts`, `test/unit/admin-ui-config.test.ts`): rotas
  protegidas, fluxo completo, grupo de administradores, negação e auditoria de quem não é admin,
  *login CSRF*, *replay* de `state`, `id_token` com `nonce`/`aud`/`iss`/`exp`/assinatura/`tid`
  errados, discovery adulterado, sessão (só hash, id novo a cada login, ociosidade e tempo
  absoluto), cookies (`HttpOnly`, `SameSite`, `__Host-`/`Secure` em https), CSRF no *logout*,
  cabeçalhos, XSS por valor armazenado, ausência de token e segredo nas páginas e nos logs, Host
  estranho. Conferi por mutação que remover a checagem de CSRF, a de autorização ou a de `nonce`
  faz testes falharem.

## Fatia 2 — editor de perfis e identidade AYKO
- **Editor de perfis** (`/profiles`, `/profiles/_new`, `/profiles/<nome>`, `POST /profiles`):
  só oferece as colunas que cada tool declara (o formulário é gerado do catálogo), com máscara
  (`redact|last4|email|cpf`) e limite de registros por tool. Cria ou edita; o nome não muda e uma
  criação nunca sobrescreve um perfil existente. Máscaras em colunas filhas (`contacts.email`)
  são preservadas e editáveis, mas só se criam pela CLI. Campos com dado pessoal ou financeiro
  levam uma etiqueta de texto (`personal data` / `financial`).
- **Todo salvamento** passa por `AdminService.saveProfile` (que valida de novo contra o catálogo),
  exige sessão, `Origin` do mesmo site e token CSRF, aceita no máximo 32 KB e grava `profile.save`
  na auditoria com `ui:<upn>` como ator.
- **Acesso efetivo** (`/users/<id>`): mostra os perfis do usuário (direto ou por grupo) e o que ele
  recebe de fato em `/mcp`, calculado pela mesma consulta e pelo mesmo `mergeGrants` que o servidor
  usa (`src/policy/store.ts`): união dos campos, menor limite (nunca acima do teto da tool) e
  máscara mais restrita. Sem perfil = "No tools" (negado por padrão).
- **Identidade AYKO v1.1** (proposta do pacote `design-ayko`): tokens copiados sem alteração
  (`src/admin/ui/brand.ts`, gerado; o tema claro vira `prefers-color-scheme`, porque a UI não tem
  script), wordmark oficial em SVG (branco no escuro, preto no claro, 30 px, com a assinatura do
  produto ao lado), violeta com texto preto, foco em Cyan, raios angulares, títulos em Konnect e
  interface em Satoshi, *skip link* e foco visível. A CSP continua sem `unsafe-inline`
  (acrescentado só `font-src 'self'`); nenhuma cor fica fora dos tokens.
- **Fontes:** o pacote recebido **não traz arquivos de fonte** (só a política). A UI usa
  `Satoshi → Arial` até que o time disponibilize os `woff2` licenciados em `ADMIN_FONTS_DIR`; só
  cinco nomes fixos são servidos e uma fonte ausente não gera regra nem 404.
- **Testes:** 12 novos de segurança do editor (sessão, CSRF/`Origin`, fronteira do catálogo,
  coluna/ferramenta/máscara/limite inválidos, criação × edição, XSS, tamanho, pré-visualização) e
  `test/unit/admin-ui-brand.test.ts` (contraste WCAG de 19 pares nos dois temas, só tokens, SVGs
  inertes, fontes, etiquetas sensíveis × catálogo). Conferi por mutação que remover a checagem de
  CSRF/`Origin` do salvamento derruba o teste.
- **Decisões do pacote ainda em aberto** (`design-ayko/PLANO-DE-IMPLEMENTACAO.md`, F0): vetor do
  símbolo "A", aprovação da Marca para as derivações de UI e o registro formal da regra de
  assinatura produto + AYKO. A v1.1 está marcada como proposta.

- **Achado em navegador real (corrigido):** com `Referrer-Policy: no-referrer` o Chromium envia
  `Origin: null` nos formulários `POST`, e a checagem de mesma origem recusava toda gravação
  (salvar perfil, criar/revogar token, sair). Os testes não pegavam isso porque o cliente de teste
  define `Origin` à mão. A política agora é `same-origin` (a origem real só vai para o próprio
  site), fixada por um teste, e conferi no Chromium que criar token, salvar perfil, revogar e sair
  funcionam. Qualquer mudança de cabeçalho nessa UI deve ser conferida em um navegador de verdade.

## Próximas fatias
1. Atribuições a usuários e grupos e desativação.
3. Tokens (autoatendimento, papel `mcp-user`), com o texto exibido uma única vez.
4. Aprovação de segunda pessoa para perfis que liberam dados de pessoas ou preços.
5. Painel de operação somente leitura (ou dashboards do OpenTelemetry).

## Depende de fora
- Registro do app **Web** no Entra para a UI (redirect `<ADMIN_PUBLIC_URL>/auth/callback`), com a
  claim `groups` no `id_token` se for usar grupos, e MFA por Conditional Access.
- Hostname, certificado e regra de acesso (rede corporativa/VPN) para a UI, separados do `/mcp`.
- Validar o login contra um tenant real (os testes usam um emissor local).
