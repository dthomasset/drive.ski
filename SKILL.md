---
name: drive-ski
description: Query live Colorado ski corridor traffic, optimal ski-day departure/return windows, per-neighborhood multi-gateway routes (I-70, US-6, US-285, US-40, CO-119, CO-72, US-24), county-filtered NWS winter alerts, and CDOT radar accuracy receipts from https://drive.ski. Activate when a user asks when to leave for or return from Colorado ski resorts or asks about I-70 / mountain pass ski traffic.
---

# Drive.Ski Colorado Mountain Corridor Skill

Use zero-auth static JSON feeds from `https://drive.ski` (updated every 15 minutes) to answer Colorado ski departure timing, return timing, route selection, and live corridor status questions.

## 1. Fast 1-GET Workflow

* **Overview / all corridors:** `GET https://drive.ski/api/v1/index.json`
* **Single-resort timing (preferred):** `GET https://drive.ski/api/v1/resorts/{slug}.json`
  * Valid slugs: `breck`, `keystone`, `copper`, `vail`, `bc`, `abasin`, `loveland`, `wp`, `eldora`, `steamboat`
* **Custom Front Range neighborhood/ZIP lookup:**
  * `GET https://drive.ski/api/v1/places.json` (US Census Colorado cities, towns, areas, and ZIP codes mapped to 6-char geohashes)
  * `GET https://drive.ski/api/v1/feeders.json` (960-node offline OSRM Front Range mesh to all 6 canyon mouths)
* **Forecast accuracy scorecard:** `GET https://drive.ski/api/v1/receipts.json`

## 2. How to Read `/api/v1/resorts/{slug}.json`

* **`summaries.today` and `summaries.tomorrow`** contain precomputed `wb` (Going Up) and `eb` (Going Home) guidance for 6 Front Range hubs (`denver`, `boulder`, `golden`, `dia`, `colorado-springs`, `fort-collins`), including `verdict`, `best_window`, `best_duration_human`, `recommended_route`, `alt_route`, `alt_delta_min`, `confidence_pct`, `strategy_options`, and full `hourly[]` curves.
* **`route_days` (8 days, `Today` through `D+7`)** contains per-gateway mountain-leg hourly durations (`m_s`, `d_m`, `st`, `cl`, `cf`, `sn`, `tc`, `r`) so you can add an arbitrary origin's feeder time from `feeders.json` (`feeder_s + m_s`) and pick the fastest open gateway for any Front Range location and hour.
* **`live_corridor`** reports real-time CDOT speeds, directional status (`FLOWING`, `SLOW`, `STOPPED`, `CLOSED`, `NO_DATA`), coverage percentage, and active OpenTMS incidents.
* **`active_alerts`** contains county-filtered NOAA/NWS winter weather warnings and advisories with exact `onset` and `ends` timestamps.

## 3. Mandatory Honesty & Safety Guardrails

1. **Always check `resort.data_provenance.data_quality` and `caveat`:** Covered secondary canyons report `public_telemetry_sources` (`live_cam_cv`, `transit_probe`, `plow_probe`). Whenever `data_quality` is `medium`, `partial`, or `low_unmeasured`, surface `caveat` directly; if `data_quality` is `low_unmeasured` (when live sensors and historical counters are offline), explicitly tell the user that times reflect free-flow baselines plus active alerts/closures only.
2. **Respect `verdict: "WINDOW_PASSED"`:** When today's ski-day window has already passed, answer from `summaries.tomorrow` (or `route_days[1]`) instead of recommending past departure hours.
3. **Respect `resort.has_evening_town: false`:** Day-only ski areas (`eldora`, `abasin`, `loveland`) close lifts at 4:00 PM with no evening village; never suggest waiting until evening for dinner there.
4. **Always include safety verification:** Remind drivers to verify live road closures and traction laws before departing.
5. **Human handoff link:** Provide an interactive anonymous short link using the format `https://drive.ski/?{slug}/{wb|eb}/{geohash6}` (for example `https://drive.ski/?breck/wb/9xj5ss` for Boulder to Breckenridge). Never put a street address in the URL.

## 4. Optional MCP Tools

If the `drive-ski` MCP server (hosted zero-auth Streamable HTTP at `https://drive.ski/mcp` or local stdio `mcp/server.mjs`) is configured in your environment, prefer calling its tools directly:

* `get_ski_departure(resort, origin, direction, date)`
* `get_corridor_status(corridor)`
* `list_resorts()`
* `get_accuracy_receipts()`
