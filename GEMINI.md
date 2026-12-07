# drive.ski: Public PWA, Open Telemetry & Edge Surface

## Core Architecture
- **Static PWA (`gh-pages`):** Zero-build vanilla ESM (`js/*`, `styles/app.css`, `index.html`, `sw.js`) backed by static JSON feeds under `api/v1/` published every 15 minutes from `SkiLLM`.
- **Cloudflare Edge (`edge/` & `mcp/`):** First-party zero-cookie beacon ingest (`/_p`), hosted Streamable HTTP MCP (`/mcp`), edge caching (`cf.cacheEverything`), and security headers.

## Non-Negotiable Invariants
- **Brand & UI Discipline:** Strictly follow [BRAND_GUIDE.md](BRAND_GUIDE.md) and `.agents/rules/brand-and-ui.md` (`V1` Optical Switchback mark, unified `styles/app.css` tokens, minimal clock-free header, 3-action footer `Share · Why ▾ · Receipts`).
- **Deploy Cache-Skew Lockstep:** Every edit to `js/*`, `styles/*`, or `icons/*` must bump `ASSET_VERSION` in `sw.js` and update `?v=N` across `index.html` (CSS, favicons, importmap, `app.js`), `about.html`, and `agents.html`.
- **Privacy & Provenance Honesty:** Zero cookies, zero third-party analytics/trackers, Colorado bounding-box enforcement on GPS/geohashes, zero em-dashes, and zero internal ML/vendor jargon in consumer copy.
- **Data Directory Hygiene:** Never commit generated `api/v1/*.json` snapshot files to `main`; `publish_drive_ski.py --push` publishes allowlisted data to `gh-pages`.

## Required Verification Gates
- `node --test tests/*.test.mjs` (must pass 100%, including brand compliance, SW cache parity, privacy, and MCP suites).
- Visual QA via headless Chrome + `read_file` on any UI, CSS, icon, or OG card change.
- `critique_scan.py . --check-diff --staged` (0 violations; keep files under ceilings).
