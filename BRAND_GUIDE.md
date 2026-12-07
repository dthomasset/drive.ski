# drive.ski Brand Guide & Design System

Canonical visual, typographic, color, and UI chrome specification for `drive.ski`. Every web page, icon, social preview card, report, and agent-rendered surface must conform to this guide (enforced automatically by `tests/drive_ski.test.mjs`).

---

## 1. Core Brand Idea & Visual Language

- **Name:** `drive.ski` (always lowercase in web headers, lockups, and digital copy; `Drive.Ski` only at the start of prose sentences when formal title case is needed).
- **Promise:** *One clear departure time for Colorado ski traffic.*
- **Visual Language:** **Warm Literary Editorial meets Alpine Corridor Telemetry.** Quiet parchment paper, crisp tabular typography, bare data curves without chartjunk, and one unmistakable geometric metaphor: the **S-curve mountain switchback segmented by traffic-condition highlights**.
- **Product Model:** Free, zero-account, zero-paywall web PWA (`https://drive.ski`) and open JSON / MCP telemetry utility. No subscriptions, no metered day passes, no native app-store wrappers, no login gates, and no cookies.
- **Anti-Patterns (Never Use):** Generic mountain-triangle clipart, dark neon-cyan dashboards, SaaS gradients, paywall/pricing badges, fake precision, or em-dashes (`U+2014`).

---

## 2. Primary Mark: `V1` Optical Switchback

The `V1` Switchback mark encodes a Colorado mountain pass road and carved ski turn across three condition-highlighted segments:
1. **Upper Alpine Pass:** Alpine Ink (`#111318` / `currentColor`) on light paper; Warm Paper (`#faf9f6`) on dark tiles.
2. **Center Departure-Window Bridge:** Site Gold (`#c8963e`), matching the interactive tap underlines and golden departure window.
3. **Lower Clear Corridor:** Deep Alpine Teal (`#0f766e`) on light paper; Emerald (`#10b981`) on dark ink surfaces for luminous low-light contrast.

### Canonical SVG Geometry (`viewBox="0 0 512 512"`)

- **App Icon & Favicon (`icons/icon.svg`):** Rounded square `rx="114"` on `#111318` Alpine Ink ground.
- **Apple Touch Icon (`icons/apple-touch-icon.png`, `180x180`):** Full-bleed opaque `#111318` square ground (no transparent corners; iOS applies its native squircle mask).
- **PWA Icons:** `icons/icon-192.png` (`192x192`) and `icons/icon-512.png` (`512x512`).
- **Bare Mark (`viewBox="100 96 312 326"`):** Used inline beside the `drive.ski` wordmark on light or dark backgrounds with no enclosing box.

### Optical Lockup Proportions (Mandatory)

Never let the mark dwarf the wordmark. Match the bare mark height to `drive.ski`'s cap-height (`~0.95x-1.05x` font size) with `0.35em-0.4em` gap:
- **App Header (`15px` bold `drive.ski`):** Inline mark `14x15px`, `gap: 6px`, upper pass uses `fill="currentColor"`, period styled with `.ds-brand-dot` (`var(--gold)`).
- **OG Card / Hero (`33px` bold `drive.ski`):** Bare mark `27x28px`, `11px` gap, gold `.` dot (`#c8963e`).
- **Minimum Clear Space:** At least `20%` of mark width around all sides; minimum bare render height `14px`.

---

## 3. Canonical Color Palette

All UI surfaces, curves, icons, and social cards MUST draw strictly from [styles/app.css](styles/app.css) tokens. Never introduce off-palette terracotta (`#c85a3b`), off-navy (`#1c2430`), or electric cyan (`#38bdf8`).

| Token | Hex | Surface / Semantic Role |
| :--- | :--- | :--- |
| `--paper` | `#faf9f6` | Primary warm parchment canvas and dark-icon upper pass |
| `--sheet` | `#ffffff` | Popover sheets, modal cards, clean elevated controls |
| `--line` | `#ece8df` | Hairline dividers, footer border, OG card inset frame |
| `--ink` | `#111318` | Primary headlines, wordmark, dark icon ground, light-mark upper pass |
| `--ink-soft` | `#4b5563` | Secondary editorial prose and attribution footers |
| `--muted` | `#626773` | Axis labels and secondary buttons (WCAG AA `>= 4.5:1` on `--paper`) |
| `--faint` | `#686e7a` | Quiet monospace footer metadata (WCAG AA on `--paper`) |
| `--gold` | `#c8963e` | Switchback bridge, wordmark dot, tap underlines, golden departure band, focus rings |
| `--green` | `#0f766e` | Flowing curve stroke, light-mark clear corridor, clear-window pills (`#ecfdf5` tint) |
| `--emerald` | `#10b981` | Dark-icon clear corridor, flowing ribbon fill, live flow dots |
| `--amber` | `#b45309` | Caution badges, stale feed notice, small uppercase kickers (`#d97706` on curve stroke) |
| `--red` | `#b91c1c` | Peak rush labels (`>= 30m` delay), closures, danger states (`#dc2626` on stopped segments) |

---

## 4. Typography & Numerical Discipline

- **UI Sans:** `-apple-system, BlinkMacSystemFont, 'SF Pro Display', 'Inter', 'Helvetica Neue', Arial, sans-serif` with `font-variant-numeric: tabular-nums`.
- **Editorial Display Serif (OG cards & feature headlines):** `'Noto Serif', Georgia, 'Times New Roman', serif`, bold `-0.015em` tracking.
- **Technical Monospace (shortlinks, footers, specs):** `ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace`.
- **Durations:** Compact `XhYm` for 60+ minutes (`1h33m`, `2h05m`) and `Xm` under 60 minutes (`48m`). Never mix decimal hours.

---

## 5. Minimal Chrome & Layout Invariants

Every element on the primary screen must earn its pixel:
- **Header (`.ds-top`):** Left side holds only `[V1 mark] drive.ski`. Right side stays empty when live data is fresh (`#ds-fresh` is `hidden` unless `isStale === true`, when it shows a quiet amber staleness warning). Never display the user's current clock time or decorative pills in the header.
- **Hero:** One large departure time (`7:00 AM`), one compact stat line (`1h33m +7m · I-70`), zero redundant pills (`Best`, `Tomorrow`, confidence dots).
- **Curve:** Bare Tufte wave curve with dashed `Free flow` aligned to the plotted route, subtle golden departure band, and WCAG AA `44px` touch targets on hour buttons.
- **Footer (`.ds-foot`):** Three primary actions (`Share · Why ▾ · Receipts`) where `Share` handles native share and clipboard link copy (no redundant `Copy link` button). Underneath sits one quiet monospace row (`Install` when installable · shortlink · `About · Agents · Feedback`).

---

## 6. Social & OpenGraph Card Specification (`1200x630`)

- Canvas: `#faf9f6` with `#ece8df` `1.5px` inset frame (`rx="18"`).
- Masthead: Bare `V1` mark (`27x28px`) + `drive.ski` left; `#b45309` uppercase kicker right; `58x4px` `#c8963e` rule below.
- Headline: Two-line serif in `#111318`.
- Graphic: Live curve gradient (`#0f766e` -> `#d97706` -> `#b91c1c` -> `#4b5563` -> `#111318`) with `#c8963e` golden window wash and `#0f766e` / `#ecfdf5` clear-window pill.
- Footer: Honest sensor attribution (`CDOT Wavetronix Radar · OpenTMS Closures · NOAA / NWS Forecasts`) and `10 Colorado Resorts · Zero Cookies`.

---

## 7. Editorial Voice & Honesty Standards

- **Plain English, Zero ML/Infra Jargon:** Never expose internal terms (`BPR`, `OTIS`, `cal_rev`, `virtual_detectors`, `TomTom`, `HERE`) in consumer surfaces.
- **Radical Transparency:** Always distinguish measured radar routes from lower-tier/unmeasured corridors, and clearly separate `pre_fix_archive` receipts from active-build receipts without hiding historical misses.
- **Zero Em-Dashes:** Never use `U+2014` or `&mdash;` in copy, HTML, JSON, or docs; use colons, parentheses, or commas.

---

## 8. Dev Process & Enforcement Checklist

1. **Before editing UI, icons, CSS, OG cards, or copy:** Read `.agents/rules/brand-and-ui.md` and keep every color inside Section 3 tokens.
2. **Whenever changing `icons/`, `styles/`, `js/`, or `index.html`:** Bump `ASSET_VERSION` in `sw.js` and sync `?v=N` across `index.html` (CSS, favicons, importmap, `app.js`), `about.html`, and `agents.html`.
3. **Mandatory Verification Gate:** Run `node --test tests/*.test.mjs` (enforces brand tokens, icon dimensions, chrome invariants, zero banned jargon, zero em-dashes, and `?v=` parity) plus visual headless-Chrome inspection (`read_file`) before committing.
