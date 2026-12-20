# Baseline and local use record

This file is the brief local record described in the performance plan. Fill it
in on the machine that actually runs the server; do not add remote telemetry
to the service.

## Baseline procedure (before changing playback/UI behaviour)

1. Build/install dependencies and, if possible, configure real YouTube cookies
   or a PoToken the same way as production.
2. Run the deterministic guardrail checks:
   `npm run perf:checks`.
3. Record idle resource use on the deployment hardware:
   `npm run perf:scenario -- --scenario idle --idle-ms 300000`.
4. Record startup and listening behaviour:
   `npm run perf:scenario -- --scenario startup --out perf/results/baseline-startup.json`
   `npm run perf:scenario -- --scenario listening --out perf/results/baseline-listening.json`
5. Run a long listening session (use a duration that matches real use, for
   example 30 minutes with a 30 second cycle pause) and record memory/cache/
   disk growth and any failed/repeated operations.
6. For each candidate change, run paired trials against a baseline checkout:
   `npm run perf:paired -- --baseline-dir <baseline-checkout> --runs 5 ...
     --out perf/results/paired-<change>.json`.
   Accept a change only when the median improvement exceeds normal run-to-run
   variation with a consistent direction and guardrails have not worsened.

## Baseline record

- Date:
- Deployment hardware (CPU, RAM, storage, OS, Node):
- Server commit:
- YouTube configuration (cookies/PoToken enabled? no secrets):
- `perf:checks` result:
- Idle samples (RSS start/end/max, CPU, cache files/bytes):
- Startup operations (search / add / play / time to first audio):
- Listening operations (first audio, seek, replay, skip, move, repeated search):
- Long session samples (duration, RSS start/end/max, cache files/workers):
- Failed/retried operations and notes on waits/stalls/unclear errors:
- Normal run-to-run variation observed:

## Paired change log

| Change | Baseline commit | Candidate commit | Runs | Key metric median change | Direction consistency | Guardrails | Decision |
| --- | --- | --- | --- | --- | --- | --- | --- |
| | | | | | | | |

## Single-user real-use notes

Keep short dated entries on the deployment machine:

- Date/time, what you did (search/add/play/seek/tab switch/network change):
- Waits long enough to notice, stalls, retries, cancelled searches, errors whose
  cause was unclear:
- Did the interface explain waiting (including transcode preparation) and
  failure, and was recovery clear?:
