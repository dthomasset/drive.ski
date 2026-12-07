---
trigger: model_decision
description: "Apply whenever creating, styling, or editing HTML, CSS, JS UI, SVGs, icons, OpenGraph cards, or consumer copy in drive.ski."
---

# drive.ski Brand & UI Enforcement Rules

1. **Canonical Spec First:** Follow [BRAND_GUIDE.md](../../BRAND_GUIDE.md) for all visual, color, typography, icon, and copy work.
2. **Strict Palette Lock:** Use ONLY tokens defined in `styles/app.css` (`#faf9f6`, `#ffffff`, `#ece8df`, `#111318`, `#4b5563`, `#626773`, `#686e7a`, `#c8963e`, `#0f766e`, `#10b981`, `#b45309`, `#d97706`, `#b91c1c`, `#dc2626`). Never introduce terracotta (`#c85a3b`), off-navy (`#1c2430`), or electric cyan (`#38bdf8`).
3. **V1 Switchback Mark & Optical Sizing:** Preserve `icons/icon.svg` (V1 Optical Switchback on `#111318` ground) and keep inline header marks sized to cap-height (`14x15px` next to `15px` `drive.ski` with `fill="currentColor"` on the upper pass and `.ds-brand-dot` in `var(--gold)`). Keep `apple-touch-icon.png` opaque `180x180`.
4. **Minimal Chrome Invariants:**
   - Never display current clock time in `.ds-top` (`#ds-fresh` remains `hidden` unless `isStale === true`).
   - Keep `Share · Why ▾ · Receipts` in `.ds-foot-actions` (never add back a duplicate `Copy link` button) and keep `Install` in `.ds-zone-foot`.
   - Never reintroduce `Best` or `Tomorrow` hero pills.
5. **Deploy Cache-Parity Lockstep:** Any edit to `styles/`, `js/`, or `icons/` must bump `ASSET_VERSION` in `sw.js` and sync `?v=` across `index.html`, `about.html`, and `agents.html`.
6. **Copy, Positioning & Verification Gate:** Free public utility only (no accounts, no payments/subscriptions, no native-app install banners beyond quiet footer PWA `Install`), zero em-dashes (`U+2014`), zero ML/vendor jargon (`BPR`, `OTIS`, `TomTom`, `HERE`), `XhYm` durations (`>= 60m`), WCAG AA contrast (`>= 4.5:1`), `44px` mobile touch targets. Always run `node --test tests/*.test.mjs` and visually inspect rendered PNGs via `read_file` before committing.
