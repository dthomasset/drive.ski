# Drive.Ski Open Corridor Data Feed

Structured, zero-auth JSON data feeds for Colorado ski corridor traffic conditions, ski-day departure windows, weather alerts, and self-graded radar accuracy receipts.

Live endpoint root: **https://drive.ski/api/v1/index.json**

## Endpoints (Updated Every 15 Minutes)

* Master catalog (1-GET discovery): `https://drive.ski/api/v1/index.json`
* Live corridors + 8-day resort hourly outlook: `https://drive.ski/api/v1/corridor.json`
* Per-resort departure guidance + hourly curves across 6 Front Range hubs (`denver`, `boulder`, `golden`, `dia`, `colorado-springs`, `fort-collins`): `https://drive.ski/api/v1/resorts/{slug}.json`
  * Slugs: `breck`, `keystone`, `copper`, `vail`, `bc`, `abasin`, `loveland`, `wp`, `eldora`, `steamboat`
* Self-graded accuracy receipts (predicted vs. CDOT Wavetronix radar): `https://drive.ski/api/v1/receipts.json`

## Agent & Machine Discovery

* Agent handbook: `https://drive.ski/llms.txt`
* OpenAPI 3.1 specification: `https://drive.ski/openapi.json`
* A2A Agent Card: `https://drive.ski/.well-known/agent-card.json`

## Provenance & Data Honesty

Every resort feed includes a `data_provenance` object reporting:

* `data_quality`: `high`, `partial`, `medium`, or `low_unmeasured`
* `traffic_model`: `live_radar_and_historical_counts`, `historical_counts_only`, or `free_flow_unmeasured`
* `live_radar_coverage_pct`: directional CDOT radar coverage percentage
* `caveat`: explicit plain-English warning when a corridor lacks live radar, historical counters, or archived hourly weather (for example, CO-119/CO-72 to Eldora).

## Attribution & Disclaimer

* Traffic and historical counts: Colorado Department of Transportation (CDOT COtrip, Wavetronix radar, OpenTMS incidents, RWIS, OTIS continuous counters).
* Forecasts and winter alerts: NOAA / National Weather Service (17 U.S.C. 105 Public Domain).
* Road baseline distances and durations: OpenStreetMap / OSRM (ODbL Produced Works).
* Experimental data feed provided AS IS with zero SLA. Always verify live closures and traction laws at [COtrip.org](https://www.cotrip.org/) before departing.
