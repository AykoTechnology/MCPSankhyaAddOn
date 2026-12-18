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
  são preservadas e, desde a fatia 5, editáveis na própria tela. Campos com dado pessoal ou financeiro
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

## Fatia 3 — papéis e tokens de autoatendimento
Papéis `admin` e `user` na sessão (migração `004_admin_ui_roles`); o usuário gera, lista e revoga os
próprios tokens (texto exibido uma única vez, só o hash gravado, limite de tokens ativos); o
administrador vê e revoga, mas não cria token para outra pessoa. Detalhes no ADR-0008.

## Fatia 4 — atribuições, grupos e estado do usuário
Atribuir e remover perfis de usuários e de grupos do Entra, ativar e desativar usuário (uma conta
desativada pela sincronização só volta pelo Entra) e a lista de grupos conhecidos. Detalhes no
ADR-0008.

## Fatia 5 — aprovação, histórico, exclusão, máscaras filhas e operação
- **Aprovação de segunda pessoa** (`/approvals`, `/approvals/<id>`): mudança que libera dado pessoal
  ou financeiro, enfraquece uma máscara ou aumenta limite fica retida até outro administrador
  aprovar. O autor só retira o pedido; validade de 7 dias; um pendente por perfil; pedido velho
  demais ou escrito contra um perfil que mudou depois não se aplica. Migração
  `005_profile_change_requests`.
- **Histórico** (`/profiles/<nome>/history`): antes e depois de cada gravação e exclusão, com quem
  pediu e quem aprovou.
- **Exclusão** de perfil sem atribuições.
- **Máscaras em colunas filhas** no editor, derivadas do esquema de saída de cada tool
  (`ToolEntry.children`); chave fora disso é recusada.
- **Painel de operação** (`/ops`), somente leitura: usuários por estado, tokens a vencer e nunca
  usados, última sincronização, aprovações pendentes, logins negados em 24 h e a auditoria com
  filtro por ação e paginação.
- **Testes:** 11 novos de segurança na UI e `test/unit/profile-policy.test.ts`. Conferi por
  mutação que cada uma destas regras derruba teste ao ser removida: requisitante aprovando o
  próprio pedido, checagem de perfil alterado, regra de campo sensível e papel de administrador nos
  `POST`.
- **Achados em navegador real (corrigidos):** depois de reter a criação de um perfil o redirecionamento
  caía em "Not found" (o perfil ainda não existe) e agora vai para `/approvals`; e o histórico
  atribuía a gravação ao aprovador, quando agora mostra quem pediu e quem aprovou.
- **Limites conhecidos:** atribuir um perfil sensível a alguém não exige aprovação (o controle está
  no conteúdo do perfil); a CLI `profile-save` grava direto, sem aprovação, e fica auditada;
  entradas de histórico anteriores a esta fatia não têm detalhe; reverter é manual (abrir o
  estado anterior no histórico e salvar de novo), sem botão de reversão.

## Depende de fora
- Registro do app **Web** no Entra para a UI (redirect `<ADMIN_PUBLIC_URL>/auth/callback`), com a
  claim `groups` no `id_token` se for usar grupos, e MFA por Conditional Access.
- Hostname, certificado e regra de acesso (rede corporativa/VPN) para a UI, separados do `/mcp`.
- Validar o login contra um tenant real (os testes usam um emissor local).
