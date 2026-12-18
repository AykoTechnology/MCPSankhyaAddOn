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

## Próximas fatias
1. Editor de perfis (só colunas declaradas pela tool, máscaras e limite) e pré-visualização do
   acesso efetivo.
2. Atribuições a usuários e grupos, desativação, histórico com antes/depois.
3. Tokens (autoatendimento, papel `mcp-user`), com o texto exibido uma única vez.
4. Aprovação de segunda pessoa para perfis que liberam dados de pessoas ou preços.
5. Painel de operação somente leitura (ou dashboards do OpenTelemetry).

## Depende de fora
- Registro do app **Web** no Entra para a UI (redirect `<ADMIN_PUBLIC_URL>/auth/callback`), com a
  claim `groups` no `id_token` se for usar grupos, e MFA por Conditional Access.
- Hostname, certificado e regra de acesso (rede corporativa/VPN) para a UI, separados do `/mcp`.
- Validar o login contra um tenant real (os testes usam um emissor local).
