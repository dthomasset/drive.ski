---
name: drive-ski
description: Query live Colorado ski corridor traffic, optimal ski-day and evening departure/return windows, arrive-by timing, multi-resort pass comparisons, per-neighborhood multi-gateway routes (I-70, US-6, US-285, US-40, CO-119, CO-72, US-24), county-filtered NWS winter alerts, and CDOT radar accuracy receipts from https://drive.ski. Activate when a user asks when to leave for or return from Colorado ski resorts, compares Colorado resorts, or asks about I-70 / mountain pass ski traffic.
---

# Drive.Ski Colorado Mountain Corridor Skill (v2.1.0)

Use the zero-auth Streamable HTTP MCP endpoint (`https://drive.ski/mcp`, protocol `2025-06-18`) or zero-auth static JSON feeds from `https://drive.ski` (updated every 15 minutes) to answer Colorado ski departure timing, arrive-by planning, multi-resort comparisons, return timing, route selection, and live corridor status questions.

## 1. Preferred MCP Tools (`https://drive.ski/mcp` or local stdio `mcp/server.mjs`)

All 5 tools return 100% `snake_case` `structuredContent` matching their declared JSON Schema `outputSchema` (normalized in v2.1.0; `content[0].text` is minified JSON; `isError: true` omits `structuredContent`):

* `get_ski_departure(resort, origin, direction, date, arrive_by, confidence_level, time_of_day)`
  * Supports resort slugs and names (`breck`, `keystone`, `copper`, `vail`, `bc`, `abasin`, `loveland`, `wp`, `eldora`, `steamboat`, plus aliases like `"Breckenridge"` or `"Mary Jane"`).
  * `date` supports `YYYY-MM-DD`, ISO timestamps, `"today"`, or `"tomorrow"`.
  * `arrive_by` (`"08:30"`, `"8:30 AM"`, `"17:30"`) with `confidence_level` (`"typical"` or `"conservative"` P90) computes `arrive_by_recommendation` via 15-minute interpolation.
  * `time_of_day` (`"ski_day"` default, `"afternoon_evening"`, or `"all"`) reads extended afternoon/evening slots (`wb_ext` 12-8 PM, `eb_ext` 8-9 PM).
* `compare_resorts(origin, direction, date, pass, resorts, arrive_by, time_of_day, confidence_level, sort_by)`
  * Compares and ranks door-to-door drive times across up to all 10 resorts in a single call, with optional `pass` (`"epic"`, `"ikon"`, `"independent"`), `resorts` subset, `arrive_by`, and `sort_by` (`"duration"`, `"delay"`, `"confidence"`).
* `get_corridor_status(corridor)`
  * Live directional CDOT radar speeds, C.R.S. 42-4-106 `traction_law_summary` / `chain_law_summary`, `mexl_status`, closures, `parking_vms`, and NWS alerts. Optional strict corridor filter (`I-70`, `US-6`, `US-285`, `US-40`, `CO-119`, `CO-72`, `US-24`).
* `list_resorts()`
  * All 10 supported resorts with `passes`, `pass_season`, `parking_status`, lift hours, `data_quality`, and live corridor summary.
* `get_accuracy_receipts(detail, limit)`
  * Self-graded CDOT radar accuracy receipts. `detail: "summary"` (default, `<= 5 KB`, `limit: 5`) omits `hourly_postmortems`; `detail: "full"` (up to `limit: 50`) includes detailed postmortems.

## 2. Fast 1-GET REST Workflow (`schema_version: "2.1"`)

* **Live corridors + alerts + parking VMS (`<= 14 KB`):** `GET https://drive.ski/api/v1/live.json`
* **All-resort 8-day comparison matrix (`<= 160 KB`):** `GET https://drive.ski/api/v1/compare.json`
* **Master catalog (passes, parking status, endpoints):** `GET https://drive.ski/api/v1/index.json`
* **Single-resort timing:** `GET https://drive.ski/api/v1/resorts/{slug}.json`
  * Valid slugs: `breck`, `keystone`, `copper`, `vail`, `bc`, `abasin`, `loveland`, `wp`, `eldora`, `steamboat`
* **Custom Front Range neighborhood/ZIP lookup:**
  * `GET https://drive.ski/api/v1/places.json` (US Census Colorado cities, towns, areas, and ZIP codes mapped to 6-char geohashes)
  * `GET https://drive.ski/api/v1/feeders.json` (960-node offline OSRM Front Range mesh to all 6 canyon mouths)
* **Forecast accuracy scorecard:** `GET https://drive.ski/api/v1/receipts.json`

## 3. Mandatory Honesty & Safety Guardrails

1. **Always check `data_quality` and `caveat`:** Covered secondary canyons report `public_telemetry_sources` (`live_cam_cv`, `transit_probe`, `plow_probe`). Whenever `data_quality` is `medium`, `partial`, or `low_unmeasured`, surface `caveat` directly; if `data_quality` is `low_unmeasured`, state explicitly that times reflect free-flow baselines plus active alerts/closures only.
2. **Surface fallback notes transparently:** Whenever `origin_fallback`, `date_fallback`, or `direction_fallback` is `true`, report the fallback `*_note` and `valid_dates` explicitly to the user.
3. **Respect `verdict: "WINDOW_PASSED"`:** When today's ski-day window has passed, answer from tomorrow or call with `time_of_day: "afternoon_evening"` for evening drive-ups/returns.
4. **Respect `has_evening_town: false`:** Day-only ski areas (`eldora`, `abasin`, `loveland`) close lifts at 4:00 PM with no evening village; never suggest waiting until evening for dinner there.
5. **Always include safety verification and `short_url`:** Remind drivers to verify live road closures and traction laws before departing, and include the returned `short_url` (with anonymous 6-char geohash, never a street address).
