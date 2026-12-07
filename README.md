# drive.ski: Colorado Ski Corridor PWA & Open Agent Telemetry

One clear departure time for Colorado ski resorts and going home, backed by zero-auth JSON telemetry updated every 15 minutes and self-graded against CDOT Wavetronix radar.

* **Web App & PWA:** [https://drive.ski/](https://drive.ski/) (anonymous 6-char geohash short links such as `?breck/wb/9xj5ss`, 100% local US Census ZIP/place autocomplete)
* **Privacy & Architecture:** [https://drive.ski/about.html](https://drive.ski/about.html)
* **For AI Agents & Developers:** [https://drive.ski/agents.html](https://drive.ski/agents.html)

## Drop-In Agent Discovery & Contracts

* **Installable Agent Skill:** `https://drive.ski/SKILL.md`
* **LLM Handbook:** `https://drive.ski/llms.txt`
* **OpenAPI 3.1.0 Schema:** `https://drive.ski/openapi.json`
* **A2A Agent Card:** `https://drive.ski/.well-known/agent-card.json`

## Zero-Dependency MCP Server (`mcp/`)

Requires Node 18+ with zero external npm dependencies. Exposes `get_ski_departure`, `get_corridor_status`, `list_resorts`, and `get_accuracy_receipts` using the exact same per-location OSRM + multi-gateway solver as the web app:

* **Local Stdio MCP (Claude Desktop, Cursor, Antigravity, Claude Code):** `node mcp/server.mjs`
* **Remote Streamable HTTP MCP (Cloudflare Workers):** `cd mcp && wrangler deploy` (`mcp/worker.mjs`)

## Public JSON Feeds (Updated Every 15 Minutes)

* Master catalog (1-GET): `https://drive.ski/api/v1/index.json`
* Per-resort departure timing + 8-day per-gateway mountain legs (`route_days`): `https://drive.ski/api/v1/resorts/{slug}.json` (`breck`, `keystone`, `copper`, `vail`, `bc`, `abasin`, `loveland`, `wp`, `eldora`, `steamboat`)
* Front Range 960-node OSRM canyon feeder table: `https://drive.ski/api/v1/feeders.json`
* US Census 2024 Colorado places & ZIP lookup: `https://drive.ski/api/v1/places.json`
* Full corridor live snapshot & 8-day outlook: `https://drive.ski/api/v1/corridor.json`
* Self-graded radar accuracy receipts: `https://drive.ski/api/v1/receipts.json`

## Attribution & Disclaimer

* Traffic & historical counts: Colorado Department of Transportation (Wavetronix radar, OpenTMS incidents, OTIS continuous counters) and public camera computer vision / RTD / Bustang / CDOT plow telemetry.
* Forecasts & winter alerts: NOAA / National Weather Service (17 U.S.C. 105 Public Domain).
* Places & ZIP codes: US Census Bureau 2024 Gazetteer (17 U.S.C. 105 Public Domain).
* Road baseline distances & durations: OpenStreetMap / OSRM (ODbL Produced Works).
* Experimental data feed provided AS IS with zero SLA. Always verify live road closures and traction laws before departing.
