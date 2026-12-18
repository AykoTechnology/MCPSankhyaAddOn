/**
 * AYKO design system v1.1 (PROPOSED) as shipped with the admin UI.
 *
 * GENERATED from design-ayko/v1.1/tokens.css and design-ayko/assets/logo/*.svg. Do not hand-edit
 * the token block: re-generate it from the design package (the only change is that the light
 * theme is a prefers-color-scheme media query, because the UI has no script to switch themes).
 * The logos are the official vectors; they must never be redrawn, recoloured or typed as text.
 */
export const TOKENS_CSS = `/* AYKO Design System — normalized UI & brand tokens · v1.1.0 (PROPOSTA).
 * Source: AYKO_BRAND_GUIDE_COLABORADORES.pdf (2024) + v1.0.0.
 * Changes vs v1.0 are tagged [v1.1] — see ../v1.1/00-analise-e-proposta.md.
 * Token names follow the product's semantic contract (docs/blueprint/docs/design/tokens.css),
 * so this file can be loaded as a [data-brand="ayko"] layer without renaming components.
 */
:root {
  /* Brand palette (exact from AYKO Brand Guide p. 05) */
  --color-brand-black: #000000;
  --color-brand-white: #FFFFFF;
  --color-brand-gray: #E1E3E3;
  --color-brand-violet: #B063FF;
  --color-brand-blue: #1A0046;
  --color-brand-cyan: #31FCF3;

  /* Brand surface gradient (allowed ONLY as background surface, NEVER on the logo — Brand Guide p. 11–12) */
  --gradient-brand-surface: linear-gradient(180deg, #B063FF 0%, #1A0046 58%, #000000 100%);

  /* Dark theme surfaces (default) */
  --color-bg-canvas: #000000;
  --color-bg-frame: #08060D;
  --color-bg-surface: #0F0B17;
  --color-bg-raised: #171124;
  --color-bg-brand-panel: #1A0046;
  --color-bg-selected: #210B45;
  --color-bg-brand-gray: #E1E3E3; /* [v1.1] Cinza AYKO reserved for index chips/labels, not for inputs */

  /* Borders */
  --color-border-subtle: #1A1426;
  --color-border-default: #261E38;
  --color-border-strong: #372B52;
  --color-border-control: #6B6180;
  --color-border-selected: #B063FF;

  /* Text */
  --color-text-primary: #FFFFFF;
  --color-text-body: #E1E3E3;
  --color-text-muted-strong: #C9CBD0;
  --color-text-secondary: #A6A3B3;
  --color-text-tertiary: #8A8699;
  --color-text-disabled: #656173;
  --color-text-link: #B063FF;
  --color-text-link-hover: #C994FF;
  --color-text-on-violet: #000000;
  --color-text-on-cyan: #000000;
  --color-text-on-blue: #FFFFFF;
  --color-text-on-action: var(--color-action-primary-fg); /* [v1.1] alias used by the product components */

  /* Actions (WCAG 2.2 AA validated) */
  --color-action-primary: #B063FF;
  --color-action-primary-fg: #000000;
  --color-action-primary-hover: #C285FF;
  --color-action-primary-press: #A457FC; /* [v1.1] #9A42F5 gave 4.47:1 with black text */
  /* [v1.1] Cyan CTA is an explicit "accent" variant (dark/brand panels only);
     "secondary" is always the outline button in both themes. */
  --color-action-accent: #31FCF3;
  --color-action-accent-fg: #000000;
  --color-action-accent-hover: #63FDF6;
  --color-action-disabled-bg: #171124;
  --color-focus-ring: #31FCF3;

  /* Semantic feedback & risk (derived to coexist with AYKO Violet/Cyan without collision) */
  --color-danger-fg: #FF6B7A;
  --color-danger-bg: rgba(255, 77, 94, 0.12);
  --color-danger-border: rgba(255, 77, 94, 0.34);
  --color-danger-solid: #D62839;

  --color-risk-critical-fg: #FF6B7A;
  --color-risk-critical-bg: rgba(255, 77, 94, 0.12);
  --color-risk-critical-solid: #FF4D5E;

  --color-risk-high-fg: #FFB366;
  --color-risk-high-bg: rgba(255, 159, 67, 0.12);
  --color-risk-high-solid: #FF9F43;

  --color-risk-medium-fg: #FFE66D;
  --color-risk-medium-bg: rgba(255, 230, 109, 0.12);
  --color-risk-medium-solid: #FFE66D;

  /* [v1.1] Low risk no longer reuses Cyan (Cyan = focus/info/brand accent). */
  --color-risk-low-fg: #7FB2FF;
  --color-risk-low-bg: rgba(127, 178, 255, 0.12);
  --color-risk-low-solid: #7FB2FF;

  --color-status-success: #3DD68C;
  --color-status-success-bg: rgba(61, 214, 140, 0.12);
  --color-status-warning: var(--color-risk-high-fg);
  --color-status-pending: var(--color-risk-medium-fg);
  --color-status-error: var(--color-risk-critical-fg);
  --color-status-info: #31FCF3;

  /* Spacing (4px base scale) */
  --space-1: 4px;
  --space-2: 8px;
  --space-3: 12px;
  --space-4: 16px;
  --space-5: 20px;
  --space-6: 24px;
  --space-8: 32px;
  --space-12: 48px;
  --space-16: 64px;

  /* Radius */
  /* [v1.1] Tighter, more angular radii — the AYKO mark and graphic elements are cut, not rounded. */
  --radius-xs: 4px;
  --radius-sm: 6px;
  --radius-md: 8px;
  --radius-lg: 8px;
  --radius-xl: 12px;
  --radius-2xl: 12px;
  --radius-3xl: 16px;
  --radius-full: 999px;

  /* Elevation (borders for structure, shadows only for floating layers) */
  --shadow-1: 0 8px 24px rgba(0, 0, 0, 0.60);
  --shadow-2: 0 20px 48px rgba(0, 0, 0, 0.78), 0 0 0 1px #372B52;

  /* Focus */
  --focus-outline: 2px solid var(--color-focus-ring);
  --focus-offset: 2px;

  /* Typography (Brand Guide p. 03–04 + CORES E FONTES AYKO.pptx: Konnect primary; exclusively Arial, Satoshi or PX Grotesk Screen secondary) */
  /* [v1.1] Konnect carries the brand voice (display, headings, navigation labels);
     Satoshi — an official AYKO support face — carries dense UI text (tables, forms, body).
     PX Grotesk Screen stays print/desktop only until a web licence exists. */
  --font-display: 'Konnect', 'Satoshi', Arial, sans-serif;
  --font-heading: 'Konnect', 'Satoshi', Arial, sans-serif;
  --font-ui: 'Satoshi', Arial, sans-serif;
  --font-mono: 'JetBrains Mono', ui-monospace, SFMono-Regular, monospace;
  --tracking-display: -0.02em;
  --tracking-heading: -0.01em;
  --tracking-label: 0.08em;

  /* Layout & density */
  --grid-columns: 12;
  --grid-gutter: 24px;
  --content-max: 1440px;
  --topbar-h: 64px;
  --nav-rail-w: 72px;
  --nav-expanded-w: 256px;
  --nav-drawer-w: 280px;
  --row-h: 48px;
  --control-h: 44px;
  --control-h-sm: 36px;

  /* Breakpoints (metadata only — cannot be used directly inside @media var()) */
  --bp-sm: 640px;
  --bp-md: 1024px;
  --bp-lg: 1440px;

  /* Motion */
  --duration-fast: 120ms;
  --duration-base: 200ms;
  --ease-standard: cubic-bezier(0.2, 0, 0, 1);

  /* Type scale */
  --font-display-size: 56px;
  --font-display-line-height: 1.02;
  --font-display-weight: 800;
  --font-display-transform: uppercase; /* [v1.1] login, hero and empty states only, as in the Brand Guide */
  --font-h1-size: 32px; /* [v1.1] 36 → 32: product pages, not editorial */
  --font-h1-line-height: 1.15;
  --font-h1-weight: 700;
  --font-h2-size: 24px;
  --font-h2-line-height: 1.25;
  --font-h2-weight: 600;
  --font-h3-size: 18px;
  --font-h3-line-height: 1.35;
  --font-h3-weight: 600;
  --font-body-size: 15px;
  --font-body-line-height: 1.6;
  --font-body-weight: 400;
  --font-body-sm-size: 14px;
  --font-body-sm-line-height: 1.5;
  --font-body-sm-weight: 400;
  --font-caption-size: 13px;
  --font-caption-line-height: 1.5;
  --font-caption-weight: 400;
  --font-micro-size: 12px;
  --font-micro-line-height: 1.4;
  --font-micro-weight: 500;
  --font-mono-size: 13px;
  --font-mono-line-height: 1.5;
  --font-mono-weight: 400;

  /* Brand logo minimum heights (Brand Guide p. 10) */
  --logo-min-h-symbol: 25px;
  --logo-min-h-wordmark: 30px;
  --logo-min-h-horizontal: 50px;
  --logo-min-h-stacked: 70px;
}

@media (prefers-color-scheme: light) {
  :root {
    --color-bg-canvas: #F4F5F6;
    --color-bg-frame: #FAFAFB;
    --color-bg-surface: #FFFFFF;
    --color-bg-raised: #F0F1F2; /* [v1.1] was #E1E3E3: grey inputs read as disabled */
    --color-bg-brand-panel: #1A0046;
    --color-bg-selected: #F3E8FF;
    --color-bg-brand-gray: #E1E3E3;
  
    --color-border-subtle: #EAECEF;
    --color-border-default: #D8DBDE;
    --color-border-strong: #C2C6CC;
    --color-border-control: #6E727A;
    --color-border-selected: #7C2AE8;
  
    --color-text-primary: #000000;
    --color-text-body: #1C1A24;
    --color-text-muted-strong: #363242;
    --color-text-secondary: #524D61;
    --color-text-tertiary: #6B667A;
    --color-text-disabled: #9995A6;
    --color-text-link: #6E1FD6;
    --color-text-link-hover: #1A0046;
  
    /* Light theme primary action uses derived Deep Violet (#6E1FD6, 6.8:1 vs #FFFFFF) */
    --color-action-primary: #6E1FD6;
    --color-action-primary-fg: #FFFFFF;
    --color-action-primary-hover: #5814B5;
    --color-action-primary-press: #1A0046;
    --color-action-accent: #1A0046; /* [v1.1] Cyan cannot carry text on light surfaces */
    --color-action-accent-fg: #FFFFFF;
    --color-action-accent-hover: #2C0A6B;
    --color-action-disabled-bg: #E1E3E3;
    --color-focus-ring: #6E1FD6;
  
    --color-danger-fg: #C4241F;
    --color-danger-bg: rgba(196, 36, 31, 0.10);
    --color-danger-border: rgba(196, 36, 31, 0.30);
  
    --color-risk-critical-fg: #C4241F;
    --color-risk-critical-bg: rgba(196, 36, 31, 0.10);
    --color-risk-high-fg: #A84F00;
    --color-risk-high-bg: rgba(255, 159, 67, 0.18);
    --color-risk-medium-fg: #7A5F00;
    --color-risk-medium-bg: rgba(255, 230, 109, 0.30);
    --color-risk-low-fg: #1F5FA8;
    --color-risk-low-bg: rgba(31, 95, 168, 0.10);
    /* [v1.1] Risk bars are non-text graphics: >= 3:1 against white, so reuse the fg values. */
    --color-risk-critical-solid: var(--color-risk-critical-fg);
    --color-risk-high-solid: var(--color-risk-high-fg);
    --color-risk-medium-solid: var(--color-risk-medium-fg);
    --color-risk-low-solid: var(--color-risk-low-fg);
  
    --color-status-success: #0F7A45;
    --color-status-success-bg: rgba(15, 122, 69, 0.12);
    --color-status-info: #006B66;
  
    --shadow-1: 0 8px 24px rgba(26, 0, 70, 0.08);
    --shadow-2: 0 20px 48px rgba(26, 0, 70, 0.14), 0 0 0 1px #D8DBDE;
  }
}
`;

/** Official wordmark: white for dark surfaces, black for light ones. */
export const LOGO_WHITE = `<svg viewBox="0 0 761.84 194.2" xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" id="Modo_de_isolamento" overflow="hidden"><defs></defs><path d="M322.5 97.1 285.93 4.36 239.37 4.36 283.97 117.47 314.46 117.47 285.93 189.84 332.49 189.84 405.62 4.36 359.06 4.36 322.5 97.1Z" stroke-width="0" fill="#FFFFFF"/><path d="M664.75 0C611.12 0 567.65 43.47 567.65 97.1 567.65 150.73 611.12 194.2 664.75 194.2 718.38 194.2 761.85 150.73 761.85 97.1 761.85 43.47 718.37 0 664.75 0ZM664.75 154.91C632.82 154.91 606.94 129.03 606.94 97.1 606.94 65.17 632.82 39.29 664.75 39.29 696.68 39.29 722.56 65.17 722.56 97.1 722.56 129.03 696.68 154.91 664.75 154.91Z" stroke-width="0" fill="#FFFFFF"/><path d="M202.81 4.36 156.25 4.36 184.79 76.73 127.72 76.73 156.25 4.36 109.7 4.36 81.16 76.73 16.07 76.73 0 117.47 65.1 117.47 36.57 189.84 83.12 189.84 111.66 117.47 184.79 117.47 156.26 189.84 202.82 189.84 239.38 97.1 239.37 97.1 202.81 4.36Z" stroke-width="0" fill="#FFFFFF"/><path d="M531.08 97.1 567.64 4.36 521.08 4.36 492.55 76.73 464.16 76.73 464.16 4.36 423.44 4.36 423.44 189.84 464.16 189.84 464.16 117.47 492.56 117.47 521.09 189.84 567.64 189.84 531.08 97.1 531.08 97.1Z" stroke-width="0" fill="#FFFFFF"/></svg>`;
export const LOGO_BLACK = `<svg viewBox="0 0 761.84 194.2" xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" id="Modo_de_isolamento" overflow="hidden"><defs></defs><path d="M322.5 97.1 285.93 4.36 239.37 4.36 283.97 117.47 314.46 117.47 285.93 189.84 332.49 189.84 405.62 4.36 359.06 4.36 322.5 97.1Z" stroke-width="0"/><path d="M664.75 0C611.12 0 567.65 43.47 567.65 97.1 567.65 150.73 611.12 194.2 664.75 194.2 718.38 194.2 761.85 150.73 761.85 97.1 761.85 43.47 718.37 0 664.75 0ZM664.75 154.91C632.82 154.91 606.94 129.03 606.94 97.1 606.94 65.17 632.82 39.29 664.75 39.29 696.68 39.29 722.56 65.17 722.56 97.1 722.56 129.03 696.68 154.91 664.75 154.91Z" stroke-width="0"/><path d="M202.81 4.36 156.25 4.36 184.79 76.73 127.72 76.73 156.25 4.36 109.7 4.36 81.16 76.73 16.07 76.73 0 117.47 65.1 117.47 36.57 189.84 83.12 189.84 111.66 117.47 184.79 117.47 156.26 189.84 202.82 189.84 239.38 97.1 239.37 97.1 202.81 4.36Z" stroke-width="0"/><path d="M531.08 97.1 567.64 4.36 521.08 4.36 492.55 76.73 464.16 76.73 464.16 4.36 423.44 4.36 423.44 189.84 464.16 189.84 464.16 117.47 492.56 117.47 521.09 189.84 567.64 189.84 531.08 97.1 531.08 97.1Z" stroke-width="0"/></svg>`;
