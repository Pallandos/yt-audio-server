# Baseline and local use record

This file is the local record for the benchmark strategy. Fill it in on the
machine that actually runs the server; do not add remote telemetry.

## Capturing a baseline

1. Configure the server as you actually use it (cookies/PoToken if applicable,
   audio preference, storage path) and build/install dependencies.
2. From the repo root, capture a baseline snapshot on the deployment hardware:

```bash
npm run perf:baseline -- --name <deployment-and-date> --repeats 3 \
  --query "Daft Punk Veridis Quo" \
  --idle-ms 60000 --long-session-ms 300000 --long-session-cycle-ms 30000
```

This writes `perf/baselines/<name>.json` and `perf/baselines/<name>.md`.
Keep the snapshot (commit it or store it with deployment notes).

3. To measure a later change, run the same workload list with a new output file
   and compare:

```bash
npm run perf:benchmark -- --workload all --repeats 3 \
  --query "Daft Punk Veridis Quo" \
  --idle-ms 60000 --long-session-ms 300000 --long-session-cycle-ms 30000 \
  --out perf/results/after-change.json
npm run perf:compare -- \
  --baseline perf/baselines/<name>.json \
  --candidate perf/results/after-change.json \
  --report perf/results/after-change.md
```

Remember that live YouTube waits vary; compare close together with
`npm run perf:paired` when checking a code change, and look at medians plus
direction consistency rather than one run.

## Baseline record

- Baseline name/file:
- Date:
- Deployment hardware (CPU, RAM, storage, OS, Node):
- Server commit:
- YouTube configuration (cookies/PoToken enabled? no secrets):
- Workloads, repeats, query/video IDs and durations:
- Key timing medians (search, controls, first audio, seek, replay):
- Idle resources (RSS, CPU, cache files/bytes):
- Listening/long-session resources (RSS start/end/max, CPU, cache/disk):
- Error/retry counts and any leftover active jobs after disconnect:
- Notes on normal run-to-run variation:

## Change comparison log

| Change | Baseline file | Candidate file | Runs/repeats | Key timing deltas | Direction consistency | Resource/error observations | Decision |
| --- | --- | --- | --- | --- | --- | --- | --- |
| | | | | | | | |

## Single-user real-use notes

Keep short dated entries on the deployment machine:

- Date/time, what you did (search/add/play/seek/tab switch/network change):
- Waits long enough to notice, stalls, retries, cancelled searches, errors whose
  cause was unclear:
- Did the interface explain waiting (including transcode preparation) and
  failure, and was recovery clear?:
