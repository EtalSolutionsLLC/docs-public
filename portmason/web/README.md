# Portmason browser utilities

Portmason browser utilities are framework-free, reusable capabilities installed from `ops/portmason/web` into Portmason-managed web applications.

## Viewport Navigation

`pm-viewport-navigation.js` is the canonical viewport-navigation contract for Portmason product and corporate sites.

It exports:

- `getViewportFrame()`
- `calculateTargetScrollTop()`
- `alignViewportTarget()`
- `navigateToHash()`
- `bindViewportNavigation()`

The contract centers a requested section within the usable viewport below the sticky header. Content taller than the usable viewport is aligned beneath the header. Reduced-motion preferences are honored.

## Build Identity

`pm-build-info.js` and `pm-build-info.css` provide the canonical Portmason Build Identity interface.

The capability:

- opens a command palette with `Ctrl+Alt+M` on Windows/Linux or `Command+Option+M` on macOS;
- exposes the `Display build info` command;
- reads only the allowlisted `build-info.json` and `deploy-info.json` fields;
- displays release, build, deployment, source, artifact, and verification identity;
- supports optional visible triggers with `data-pm-build-info-trigger`;
- contains no framework, application-account, customer-data, shell, or arbitrary-command dependency.

pm-setup installs it in every site on every run (`pm_web_install_build_identity`, called from
`pm_web_setup` in `pm-helpers-web`): it copies the canonical assets into the site's `assets/`,
idempotently adds the stylesheet, metadata and module tags, and materializes `build-info.json`
for the build pm-setup just allocated. The pages are the site's `site.template.html` when it has
one (its other pages are generated from it), otherwise every page with a `<head>` and a `<body>`
outside `partials/` and `assets/`. A directory without an `index.html` or `site.template.html` is
not a site and is left alone.

To install it in one site by hand:

```bash
pm-install-web-build-info --site-dir "$PROJECT_ROOT/public" [--entry-file PATH]...
```

The standard metadata contract is:

- `/build-info.json`
- `/deploy-info.json`
- `/artifact-manifest.json`

Applications with restrictive static-file allowlists must explicitly serve those paths.

## Consent-gated Google Tag Manager

`base/assets/js/pm-web-analytics.js` and `base/assets/css/pm-web-analytics.css` provide Portmason's local consent interface and consent-gated GTM loader.

The capability:

- sets Google Consent Mode to denied before any Google code can load;
- loads Google Tag Manager only after analytics consent is granted;
- keeps advertising and personalization storage denied;
- provides an accessible analytics preference banner and dialog;
- remembers the visitor's choice in a necessary, first-party cookie;
- removes first-party Google Analytics cookies when analytics consent is denied;
- leaves GA4 configuration, page views, and analytics events entirely to GTM.


Include these two lines
  <!-- PM:TRACKING-CONSENT-PART1 -->
  <!-- /PM:TRACKING-CONSENT-PART1 -->
directly beneath <head>

Include these two lines
  <!-- PM:TRACKING-CONSENT-PART2 -->
  <!-- /PM:TRACKING-CONSENT-PART2 -->
directly beneath <body>

Be sure to include this global var in your .env file
GTM_CONTAINER_ID=GTM-XXXXXXX

Configure the Google tag, GA4 stream, page views, events, and route scope in
the matching GTM container. The local capability deliberately has no GA4
measurement ID and emits no analytics events.

Applications that emit a Content Security Policy must allow:

- scripts from `https://www.googletagmanager.com`;
- connections to `https://www.googletagmanager.com`, `https://*.google-analytics.com`, and `https://*.analytics.google.com`;
- images from `https://*.google-analytics.com` and `https://*.googletagmanager.com`.
## Site theme tokens

The consent banner and preferences (`pm-web-analytics.css`), the confirm dialog
(`templates/pmt-dialog.css`) and the build identity palette (`pm-build-info.css`)
take their look from optional `--pm-theme-*` custom properties. A site sets them
once on `:root`, usually by mapping its own variables, and doesn't edit the
Portmason files. If a token isn't set, its original Portmason value is used, so
sites that set nothing look the same as before.

| Token | Used for |
|---|---|
| `--pm-theme-font` | Font family |
| `--pm-theme-surface` | Panel background |
| `--pm-theme-surface-muted` | Secondary button background |
| `--pm-theme-surface-hover` | Secondary button hover |
| `--pm-theme-ink` | Text |
| `--pm-theme-muted` | Secondary text, dialog kicker |
| `--pm-theme-border` | Borders |
| `--pm-theme-accent` | Primary button, dialog accent stripe (a colour) |
| `--pm-theme-accent-hover` | Primary button hover |
| `--pm-theme-accent-ink` | Text on the accent |
| `--pm-theme-danger` | Destructive confirm button |
| `--pm-theme-focus` | Focus ring |
| `--pm-theme-radius` | Panel corners |
| `--pm-theme-control-radius` | Button corners |
| `--pm-theme-shadow` | Panel shadow |
| `--pm-theme-backdrop` | Modal backdrop |

Example (a site whose palette uses `--ink`, `--paper` and `--cream`):

```css
:root {
  --pm-theme-font: Arial, Helvetica, sans-serif;
  --pm-theme-surface: var(--paper);
  --pm-theme-surface-muted: var(--cream);
  --pm-theme-ink: var(--ink);
  --pm-theme-accent: var(--ink);
  --pm-theme-radius: 20px;
}
```
