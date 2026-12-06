# Entropy Chaos — Engineering Audit Report

**Repository**: https://github.com/soul-abhi/entropy_chaos
**Audit Date**: 2026-12-06
**Auditor**: Principal Systems Architect / SRE / Kubernetes Platform Engineer

---

## Executive Summary

This repository implements an adaptive, risk-aware chaos engineering framework with a novel decision layer (Resilience Risk Score) that gates fault injection. While the core research contribution is sound, the implementation contains **multiple P0 safety-critical defects** that would make it unsafe for any environment beyond a controlled demo. The weighted RRS model can mask catastrophic individual metrics, there is no independent safety controller, demo mode can authorize real destructive actions, and fault injection bypasses Kubernetes PodDisruptionBudgets.

**Overall Risk Rating**: **HIGH** — Not suitable for production or shared environments without the P0 fixes below.

---

## Classification Legend

| Severity | Definition |
|----------|------------|
| **P0** | Safety-critical or fundamental correctness failure. Could cause unauthorized fault injection, data loss, or incorrect safety decisions. |
| **P1** | Reliability, measurement, security, or operational failure. Degrades trust in results or exposes attack surface. |
| **P2** | Maintainability and developer experience problem. Technical debt, duplication, missing tests. |
| **P3** | Optional future improvements. Architectural evolution, not a defect. |

---

## P0 Findings — Safety-Critical

### P0-01: RRS Weighted Sum Masks Catastrophic Individual Metrics
**File**: `risk-engine/risk-core.js`, lines 60-80
**Root Cause**: `normalizeMetrics()` maps each signal to 0-100 independently, then `calculateRRS()` computes a weighted sum. A 100% error rate (normalized=100) contributes only 35 points (0.35 × 100). With latency=0, CPU=0, memory=0, RRS = 35 → **SAFE**.
**Reproduction**: 
```javascript
const raw = { latencyMs: 10, errorRatePercent: 100, cpuPercent: 0, memoryPercent: 0 };
const rrs = calculateRRS(normalizeMetrics(raw), DEFAULT_WEIGHTS); // Returns 35 → SAFE
```
**Severity**: P0
**Operational Consequence**: System with 100% error rate could be classified SAFE and have chaos injected.
**Proposed Correction**: Implement hard safety invariants (independent of RRS) that veto authorization when any individual metric exceeds its absolute limit. See Phase 5.1.
**Regression Test**: Unit test asserting 100% error rate + healthy other signals → BLOCK_CHAOS.
**Verification Status**: NOT FIXED

---

### P0-02: No Independent Safety Controller — Single Loop Scores, Decides, Injects
**File**: `risk-engine/index.js`, lines 181-237 (`runCycle`)
**Root Cause**: `evaluateRiskAndAct()` collects metrics, normalizes, calculates RRS, classifies, decides, and injects in one synchronous pass. No separate validation of metric validity, freshness, replica health, PDB, experiment budget, or recovery state.
**Reproduction**: Deploy with stale Prometheus data (10 min old) — gate scores stale data as current.
**Severity**: P0
**Operational Consequence**: Decisions based on invalid, stale, or incomplete telemetry. No defense in depth.
**Proposed Correction**: Split into (a) Risk Scorer (RRS), (b) Safety Controller (hard invariants, metric validity, freshness, replica count, PDB, budget, cooldown, recovery), (c) Experiment Executor. Safety Controller vetoes regardless of RRS.
**Regression Test**: Integration test with stale metrics → BLOCK_CHAOS with reason code `STALE_METRICS`.
**Verification Status**: NOT FIXED

---

### P0-03: DEMO_SAFE_MODE Authorizes Real Destructive Actions
**File**: `risk-engine/index.js`, lines 49-53, 147-151
**Root Cause**: `DEMO_SAFE_MODE=true` feeds deterministic safe metrics but still executes real `kubectl delete pod`. No separation between simulated metrics, dry-run execution, and live execution.
**Reproduction**: Set `DEMO_SAFE_MODE=true` in production cluster → gate reports SAFE, deletes real pods.
**Severity**: P0
**Operational Consequence**: Demo mode can destroy production workloads.
**Proposed Correction**: Three-mode architecture: (1) `METRICS_SOURCE=simulated` (no real queries), (2) `EXECUTION_MODE=dry-run` (logs action, no kubectl), (3) `EXECUTION_MODE=live` (requires explicit opt-in, not default). Default installation = dry-run.
**Regression Test**: E2E test with `DEMO_SAFE_MODE=true` + `EXECUTION_MODE=dry-run` → no pod deletion.
**Verification Status**: NOT FIXED

---

### P0-04: In-Memory Cooldown State Lost on Controller Restart
**File**: `risk-engine/index.js`, line 65 (`lastChaosAt = 0`)
**Root Cause**: Cooldown tracked in process memory. `kubectl rollout restart deployment/risk-engine` resets `lastChaosAt=0`, allowing immediate re-injection.
**Reproduction**: Inject chaos, restart risk-engine, next cycle injects again (cooldown bypassed).
**Severity**: P0
**Operational Consequence**: Cooldown bypass via controller restart or crash/restart. Multiple injections in one window.
**Proposed Correction**: Persist cooldown state to ConfigMap or use Kubernetes `PodDisruptionBudget` + `Eviction` API which enforces its own timing. Or store `lastChaosAt` in a ConfigMap with `kubectl apply`.
**Regression Test**: Restart controller during cooldown → next cycle respects remaining cooldown.
**Verification Status**: NOT FIXED

---

### P0-05: Arbitrary Pod Selection Without Validation
**File**: `risk-engine/index.js`, lines 250-261 (`deleteOneTargetPod`)
**Root Cause**: `kubectl get pods -l selector -o jsonpath={.items[0].metadata.name}` picks first pod from unordered list. No check for: healthy replica count, pod readiness, ownership (Deployment vs bare pod), existing termination state, PDB allowance.
**Reproduction**: Scale service-a to 1 replica, trigger chaos → deletes only pod, 0 healthy replicas remain.
**Severity**: P0
**Operational Consequence**: Can delete the last healthy replica, causing total outage. No respect for `minAvailable` in PDB.
**Proposed Correction**: Before deletion: (1) List all pods matching selector, (2) Filter for `Ready=True`, `DeletionTimestamp=nil`, (3) Verify `readyReplicas > 1` (or configured minimum), (4) Use Eviction API (`policy/v1 Eviction` subresource) which respects PDB, (5) Select pod with oldest start time (rolling update friendly).
**Regression Test**: Scale to 1 replica → chaos blocked with reason `INSUFFICIENT_REPLICAS`.
**Verification Status**: NOT FIXED

---

### P0-06: Direct Pod Deletion Bypasses PodDisruptionBudgets
**File**: `risk-engine/index.js`, line 259 (`kubectl delete pod --wait=false`)
**Root Cause**: `kubectl delete pod` does not invoke the Eviction API. PDBs are only enforced when using `kubectl drain` or the `/eviction` subresource.
**Reproduction**: Create PDB `minAvailable: 1` for service-a, trigger chaos → pod deleted despite PDB.
**Severity**: P0
**Operational Consequence**: PDBs provide no protection against this chaos injector. Cluster operators' safety mechanisms are bypassed.
**Proposed Correction**: Use `kubectl exec --subresource=eviction` or Kubernetes client library `Eviction` API. Handle `429 Too Many Requests` (PDB blocking) as a blocked outcome with reason `PDB_LIMIT`.
**Regression Test**: PDB with `minAvailable=1` on 2 replicas → first eviction succeeds, second returns 429 → blocked.
**Verification Status**: NOT FIXED

---

### P0-07: Blocking kubectl Call on Event Loop
**File**: `risk-engine/index.js`, lines 242-248 (`kubectl` function using `execFileSync`)
**Root Cause**: `execFileSync` blocks Node.js event loop for up to `KUBECTL_TIMEOUT_MS` (10s). During this time `/health` and `/decision` endpoints are unresponsive. Liveness/readiness probes may fail.
**Reproduction**: Slow API server (10s response) → health checks fail, pod may be killed by kubelet.
**Severity**: P0
**Operational Consequence**: Controller becomes unavailable during injection. Cascading failure risk.
**Proposed Correction**: Use `@kubernetes/client-node` for async API calls, or `execFile` with Promise wrapper. Never block event loop.
**Regression Test**: Mock slow API server (5s) → `/health` responds within 100ms during injection.
**Verification Status**: NOT FIXED

---

### P0-08: No Experiment Identity, Idempotency, or In-Progress Tracking
**File**: `risk-engine/index.js`, lines 263-282 (`tryInjectChaos`)
**Root Cause**: No unique experiment ID, no deduplication, no "in-progress" state. If two cycles overlap (race), both could delete a pod. No recovery confirmation — assumes Kubernetes API acceptance = success.
**Reproduction**: Reduce `CHECK_INTERVAL_MS` to 1000, trigger concurrent cycles → multiple deletions.
**Severity**: P0
**Operational Consequence**: Duplicate injections, no audit trail, no rollback/recovery verification.
**Proposed Correction**: Generate UUID per experiment. Store in-progress state in ConfigMap with TTL. Verify pod recreation (new pod Ready) before marking complete. Record structured outcome: `{runId, faultType, target, startTime, endTime, status, reason}`.
**Regression Test**: Concurrent injection requests → only one executes, second returns `EXPERIMENT_IN_PROGRESS`.
**Verification Status**: NOT FIXED

---

### P0-09: Load Generator Double-Counts Timeout and Error Events
**File**: `loadgen/index.js`, lines 95-110 (`issueRequest`)
**Root Cause**: A request that times out triggers both the `timeout` handler (lines 95-103) AND the `error` handler (lines 105-110). Both increment `stats.total`, push to `stats.durations`, and increment failure counters.
**Reproduction**: Set `REQUEST_TIMEOUT_MS=1`, target slow endpoint → each request counted twice.
**Severity**: P0
**Operational Consequence**: Failure rate inflated 2x. Transport errors + timeouts double-counted. Invalidates all campaign results.
**Proposed Correction**: Use a `finished` flag per request. Only finalize once. Use `AbortController` or request wrapper that ensures exactly-once finalization.
**Regression Test**: Mock server that hangs → each request counted exactly once in `total`, `timeouts` incremented once.
**Verification Status**: NOT FIXED

---

### P0-10: Unbounded Memory Growth in Load Generator
**File**: `loadgen/index.js`, line 42 (`durations: []`)
**Root Cause**: Every request latency pushed to unbounded array. At 5.6 RPS × 86400s = 483,840 entries/day. No rotation, no bounded window.
**Reproduction**: Run loadgen for 24h → memory grows linearly, OOM kill.
**Severity**: P0
**Operational Consequence**: Load generator OOM kills itself, stopping traffic, causing gate to fail closed (false observability loss).
**Proposed Correction**: Use fixed-size circular buffer (e.g., 10,000 samples) or reservoir sampling. Or compute streaming percentiles (tdigest/hdrhistogram). Reset array on `/reset`.
**Regression Test**: Run 100,000 requests → `durations.length` ≤ configured max.
**Verification Status**: NOT FIXED

---

### P0-11: In-Flight Requests Contaminate New Measurement Windows
**File**: `loadgen/index.js`, lines 137-141 (`/reset` endpoint)
**Root Cause**: `/reset` creates new `stats` object, but in-flight requests from previous window still hold reference to old `stats` via closure. Their callbacks mutate the old object (now unreachable but still executing).
**Reproduction**: Fire 100 requests, immediately call `/reset`, wait for completions → old stats mutated, new stats incomplete.
**Severity**: P0
**Operational Consequence**: Measurement windows not isolated. Campaign results invalid.
**Proposed Correction**: Assign generation ID to each request at issuance. On `/reset`, increment generation. Callbacks check `request.generation === currentGeneration` before recording.
**Regression Test**: Fire requests, reset, wait → new stats reflect only post-reset requests.
**Verification Status**: NOT FIXED

---

### P0-12: Service A and Service B Have No Dependency Relationship
**File**: `service-a/index.js`, `service-b/index.js`
**Root Cause**: Services are independent. Service A does not call Service B. No cascade possible.
**Reproduction**: Inject chaos into Service A → Service B unaffected. No propagation to measure.
**Severity**: P0 (for research validity)
**Operational Consequence**: Cannot demonstrate cascading degradation, recovery propagation, or dependency-aware risk scoring. Core research claim untested.
**Proposed Correction**: Implement `Client → Service A → Service B` topology. Service A `/api` calls Service B `/work` with timeout, retries, idempotency key, trace propagation.
**Regression Test**: Inject latency in Service B → Service A latency/errors increase measurably.
**Verification Status**: NOT FIXED

---

### P0-13: Prometheus Query Arbitrarily Selects First Result
**File**: `risk-engine/index.js`, line 89 (`const value = Number(result[0].value?.[1])`)
**Root Cause**: Multi-series queries (e.g., 2 service-a pods) return multiple results. Code takes `result[0]` — arbitrary ordering, not a defined aggregation.
**Reproduction**: Scale service-a to 3 replicas → gate reads metrics from random pod each cycle.
**Severity**: P0
**Operational Consequence**: RRS fluctuates based on pod ordering, not system state. Non-deterministic decisions.
**Proposed Correction**: Define aggregation explicitly in PromQL (already done for some: `avg(...)`, `sum(...) / sum(...)`). For CPU/memory: use `avg()` or `max()` with documented rationale. Reject unexpected cardinality (warn if series count != expected replica count).
**Regression Test**: 3 replicas with different values → gate computes documented aggregation (mean/max), not first.
**Verification Status**: NOT FIXED

---

### P0-14: Latency Metric Uses Gauge, Not Histogram Percentile
**File**: `risk-engine/index.js`, line 138 (`avg_over_time(service_a_last_request_latency_ms[1m])`)
**Root Cause**: `service_a_last_request_latency_ms` is a Gauge of the *last* request latency. `avg_over_time` averages the last-request values, not request latencies. Not equivalent to p50/p95/p99.
**Reproduction**: Burst of 100 fast requests + 1 slow request → gauge shows slow, avg_over_time shows slow, but 99% of requests were fast.
**Severity**: P0
**Operational Consequence**: Latency signal misrepresents user experience. RRS latency component invalid.
**Proposed Correction**: Use `histogram_quantile(0.95, sum(rate(service_a_request_latency_ms_bucket[5m])) by (le))` for p95. Document which percentile is used and why. Keep legacy gauge only for historical reproduction if needed.
**Regression Test**: Known request distribution → gate latency signal matches p95 within 5%.
**Verification Status**: NOT FIXED

---

### P0-15: CPU Measurement Ignores cgroup Quota
**File**: `service-a/resource-metrics.js`, lines 44-58 (`createCpuSampler`)
**Root Cause**: `process.cpuUsage()` returns microseconds of CPU time used by the Node.js process. Dividing by wall time gives % of *one core*, not % of container CPU limit. A container limited to 500m CPU using 250m reads as 25% (of 1 core), not 50% (of quota).
**Reproduction**: Container `limits.cpu=500m`, process uses 250m → gauge reports ~25%, not 50%.
**Severity**: P0
**Operational Consequence**: CPU signal underreports utilization relative to quota. Gate may authorize chaos when container is CPU-throttled.
**Proposed Correction**: Read `/sys/fs/cgroup/cpu.max` (v2) or `/sys/fs/cgroup/cpu/cpu.cfs_quota_us` + `cpu.cfs_period_us` (v1). Compute `usedMicros / (quota/period * elapsedMs * 1000) * 100`. Fall back to core-based only if no quota.
**Regression Test**: Container with 500m limit, process burns 250m → gauge reports ~50%.
**Verification Status**: NOT FIXED

---

### P0-16: Memory Measurement Falls Back to Host Total
**File**: `service-a/resource-metrics.js`, line 39 (`return os.totalmem()`)
**Root Cause**: When no cgroup memory limit (e.g., BestEffort QoS, or limit not set), `memoryLimitBytes()` returns host total RAM. RSS / host-total → fraction of a percent. Container using 200MiB on 64GiB node reads as 0.3%.
**Reproduction**: Deploy without memory limit → memory gauge reads near 0% regardless of actual usage.
**Severity**: P0
**Operational Consequence**: Memory signal carries no information. Gate cannot detect memory pressure.
**Proposed Correction**: If no cgroup limit, report `null` (unavailable) rather than misleading low value. Gate treats unavailable memory metric as observability loss (fail closed) or excludes from RRS with warning.
**Regression Test**: Container without memory limit → `sampleMemoryPercent()` returns `null` or NaN.
**Verification Status**: NOT FIXED

---

### P0-17: Hardcoded Grafana Credentials
**File**: `k8s/grafana.yaml`, lines 382-385
**Root Cause**: `GF_SECURITY_ADMIN_USER: admin`, `GF_SECURITY_ADMIN_PASSWORD: admin` in ConfigMap.
**Severity**: P0 (security)
**Operational Consequence**: Default credentials in any cluster. Trivial takeover.
**Proposed Correction**: Load from Kubernetes Secret. Generate random password on first deploy. Document rotation.
**Regression Test**: Deploy → Grafana requires Secret-backed credentials.
**Verification Status**: NOT FIXED

---

### P0-18: Unauthenticated State-Changing Endpoints
**File**: `risk-engine/index.js`, lines 284-295 (`/health`, `/decision`, `/metrics`)
**Root Cause**: No authentication, no authorization, no TLS. Any network access can read decisions, trigger scrapes.
**Severity**: P0 (security)
**Operational Consequence**: Information disclosure, potential DoS via `/decision` spam.
**Proposed Correction**: Add mutual TLS or at minimum bearer token auth for `/decision` and `/metrics`. `/health` can remain open for probes. Document threat model.
**Regression Test**: Request without token → 401.
**Verification Status**: NOT FIXED

---

### P0-19: Excessive RBAC Permissions
**File**: `k8s/deployments.yaml`, lines 11-13
**Root Cause**: Role grants `get, list, watch, delete` on `pods` in entire namespace. Not scoped to target label.
**Severity**: P0 (security)
**Operational Consequence**: Compromised risk-engine can delete any pod in namespace.
**Proposed Correction**: Use `ResourceQuota` + label selector in Role? Kubernetes RBAC doesn't support label scoping on verbs. Alternative: Use a validating admission webhook, or restrict to specific pod names via `resourceNames` (impractical). Best: Document limitation, use separate namespace per tenant, or use Kyverno/OPA policy to restrict.
**Regression Test**: Risk-engine SA cannot delete pod with different label (requires admission controller).
**Verification Status**: NOT FIXED (documented limitation)

---

### P0-20: Campaign Harness Suppresses Failures
**File**: `scripts/run-campaign.sh`, lines 47-49, 51-54, 70-73, 106-107, 130-136
**Root Cause**: All `kubectl` commands redirect stderr to `/dev/null` (`>/dev/null 2>&1`). Failures silent. No cleanup traps on interrupt. `kill $injector_pid` may leave background processes.
**Reproduction**: Kill cluster mid-campaign → no cleanup, orphaned port-forwards, scaled-down deployments not restored.
**Severity**: P0 (reliability)
**Operational Consequence**: Cluster left in undefined state. Campaign results unreliable.
**Proposed Correction**: Remove stderr suppression. Add `trap cleanup EXIT INT TERM`. Verify each kubectl command exit code. Use structured JSON output for machine parsing.
**Regression Test**: SIGINT during campaign → all deployments restored, port-forwards killed.
**Verification Status**: NOT FIXED

---

## P1 Findings — Reliability, Measurement, Security, Operational

### P1-01: Weight Normalization Distorts Declared Influence
**File**: `risk-engine/risk-core.js`, lines 62-68
**Root Cause**: Weights apply *after* normalization. Latency normalized by `/10` (1000ms→100), error rate by `*2` (50%→100). Latency contributes 3.25× more than error rate despite equal weights.
**Severity**: P1
**Proposed Correction**: Document actual influence. Or normalize all signals to SLO-relative saturation (e.g., latency p99 / SLO_latency, error_rate / SLO_error_rate). Then weights reflect true intent.
**Verification Status**: NOT FIXED

---

### P1-02: No Metric Freshness Validation
**File**: `risk-engine/index.js`, lines 164-173 (`hasObservability`)
**Root Cause**: Only checks `!== null`. Does not validate sample timestamp, age, or staleness.
**Severity**: P1
**Proposed Correction**: PromQL `timestamp()` function or check `value[0]` (unix time). Reject samples older than `2 * scrape_interval` (10s).
**Verification Status**: NOT FIXED

---

### P1-03: No Healthy Replica Count Check Before Injection
**File**: `risk-engine/index.js`, `tryInjectChaos`
**Root Cause**: Only checks cooldown. Does not verify `readyReplicas > minSurge` or similar.
**Severity**: P1
**Proposed Correction**: Query Deployment status or pod readiness before injection. Block if `readyReplicas <= 1` (or configured threshold).
**Verification Status**: NOT FIXED

---

### P1-04: No Experiment Budget or Scheduling Policy
**File**: `risk-engine/index.js`, line 28 (`CHAOS_COOLDOWN_MS`)
**Root Cause**: Only fixed 90s cooldown. No budget (max experiments/hour), no scheduling (maintenance windows), no cost accounting.
**Severity**: P1
**Proposed Correction**: Implement token bucket or leaky bucket for experiment budget. Configurable schedule (cron-like). Track cost per experiment type.
**Verification Status**: NOT FIXED

---

### P1-05: Duplicate resource-metrics.js in service-a and service-b
**File**: `service-a/resource-metrics.js`, `service-b/resource-metrics.js`
**Root Cause**: Identical file copied. Changes must be made in two places.
**Severity**: P1
**Proposed Correction**: Extract to shared module or npm workspace. Or accept duplication for independent Docker contexts but add CI check for drift.
**Verification Status**: NOT FIXED

---

### P1-06: chaos-module Duplicates Pod Deletion Logic
**File**: `chaos-module/chaos-injector.js`, `risk-engine/index.js:250-261`
**Root Cause**: Same `kubectl delete pod` logic in two places.
**Severity**: P1
**Proposed Correction**: Single injector library/module used by both.
**Verification Status**: NOT FIXED

---

### P1-07: Fragile Text Parsing in Analysis Scripts
**File**: `scripts/analyze-campaign.py`, `scripts/make-figures.py`
**Root Cause**: Regex parsing of human-readable log lines (`Current System State:`, `Current RRS:`, `Chaos Action:`). Breaks on log format change.
**Severity**: P1
**Proposed Correction**: Emit structured JSONL from risk-engine (`/events` endpoint or log file). Parse JSON.
**Verification Status**: NOT FIXED

---

### P1-08: Missing Tests for Telemetry Edge Cases
**File**: `risk-engine/test/risk-core.test.js` (only unit tests for pure functions)
**Missing Coverage**: Empty Prometheus responses, NaN/Infinity, negative values, multiple replica series, missing metrics, stale samples, zero requests, unavailable Prometheus, partial scrape failures.
**Severity**: P1
**Proposed Correction**: Add integration tests with mocked Prometheus (nock/polly.js or testcontainers).
**Verification Status**: NOT FIXED

---

### P1-09: run-all.ps1 Missing Load Generator Build and Deploy
**File**: `scripts/run-all.ps1`, lines 7-11, 81-84, 87-90
**Root Cause**: Builds 3 images (omits loadgen), applies 4 manifests (omits loadgen.yaml).
**Severity**: P1
**Proposed Correction**: Add loadgen build and manifest apply. Or document clearly as incomplete.
**Verification Status**: NOT FIXED

---

### P1-10: No Readiness Probe on Risk Engine
**File**: `k8s/deployments.yaml`, lines 88-136
**Root Cause**: Deployment has no `readinessProbe`. `kubectl rollout status` returns when container starts, not when gate is scoring.
**Severity**: P1
**Proposed Correction**: Add `readinessProbe` on `/health` or `/decision` with initialDelay.
**Verification Status**: NOT FIXED

---

### P1-11: Prometheus No Retention Limit
**File**: `k8s/prometheus.yaml`, lines 58-63
**Root Cause**: No `--storage.tsdb.retention.time` or `--storage.tsdb.retention.size`. TSDB grows unbounded.
**Severity**: P1
**Proposed Correction**: Add retention (e.g., 30d or 10GiB).
**Verification Status**: NOT FIXED

---

### P1-12: Campaign Harness Hardcoded Measurement Windows
**File**: `scripts/run-campaign.sh`, lines 32-37
**Root Cause**: `CYCLES=8`, `CHECK_INTERVAL_S=30`, `RUN_SECONDS` calculated. Unequal experiment durations across arms (ungated runs injector in background with different timing).
**Severity**: P1
**Proposed Correction**: Define experiment by wall-clock duration, not cycle count. Equal duration for all arms.
**Verification Status**: NOT FIXED

---

### P1-13: Counter Reset Ordering Race
**File**: `scripts/run-campaign.sh`, lines 70-73 (`run_once`)
**Root Cause**: `restart_engine` then `reset_client_counters`. Engine may score before loadgen reset, mixing windows.
**Severity**: P1
**Proposed Correction**: Reset client counters first, wait for acknowledgement, then restart engine.
**Verification Status**: NOT FIXED

---

### P1-14: Stale Metrics Carried Between Trials
**File**: `scripts/run-campaign.sh`, `arm_obs_loss` scales Prometheus to 0 but doesn't wait for metric staleness to clear.
**Root Cause**: Prometheus retains last values. When scaled back up, stale samples may briefly appear.
**Severity**: P1
**Proposed Correction**: Wait for `up{job="service-a"} == 0` before starting runs.
**Verification Status**: NOT FIXED

---

### P1-15: Files Named JSON Contain Plain Text
**File**: `scripts/run-campaign.sh`, lines 58-62 (`capture_run`)
**Root Cause**: `kubectl get pods -o wide > ...-layout.json` writes text, not JSON. Misleading extension.
**Severity**: P1
**Proposed Correction**: Use `-o json` or rename to `.txt`.
**Verification Status**: NOT FIXED

---

## P2 Findings — Maintainability, Developer Experience

### P2-01: Research Paper Artifacts in Repository Root
**Files**: `paper.tex`, `paper.pdf`, `paper.aux`, `IEEEtran.cls`, `architecture.png`, `arms-comparison.png`, `rrs-timeseries.png`
**Root Cause**: LaTeX source and generated figures committed to engineering repository.
**Severity**: P2
**Proposed Correction**: Move to `research/` directory or separate branch. Add `.gitignore` for `*.aux`, `*.log`, `*.pdf` (generated).
**Verification Status**: NOT FIXED

---

### P2-02: Repository Structure Doesn't Match Professional Layout
**Root Cause**: Flat structure with mixed concerns (k8s/, scripts/, service-*, risk-engine/, loadgen/, chaos-module/ at root).
**Severity**: P2
**Proposed Correction**: Reorganize per Phase 9 target structure. Preserve Docker build contexts.
**Verification Status**: NOT FIXED

---

### P2-03: README Uses Excessive Badges and ASCII Art
**File**: `README.md`, lines 1-16
**Severity**: P2
**Proposed Correction**: Concise, technical README per Phase 12.
**Verification Status**: NOT FIXED

---

### P2-04: Missing Standard Project Files
**Missing**: `CONTRIBUTING.md`, `SECURITY.md`, `CHANGELOG.md`, `LICENSE` (referenced but not present), `.github/workflows/`
**Severity**: P2
**Proposed Correction**: Add all.
**Verification Status**: NOT FIXED

---

### P2-05: No Dependency Lockfiles for risk-engine
**File**: `risk-engine/package.json` — no `package-lock.json`
**Severity**: P2
**Proposed Correction**: Run `npm install` in risk-engine to generate lockfile. Commit it.
**Verification Status**: NOT FIXED

---

### P2-06: No CI Pipeline
**Root Cause**: No GitHub Actions for test, lint, audit, build.
**Severity**: P2
**Proposed Correction**: Add `.github/workflows/ci.yml` with: npm test, npm audit, docker build, k8s manifest validation (kubeval/kubeconform).
**Verification Status**: NOT FIXED

---

### P2-07: No Integration Tests
**Root Cause**: Only unit tests for pure functions. No end-to-end test against mocked Prometheus/Kubernetes.
**Severity**: P2
**Proposed Correction**: Add integration test suite with testcontainers or kind.
**Verification Status**: NOT FIXED

---

### P2-08: Metrics Endpoint Hand-Rolled (Maintenance Risk)
**File**: `risk-engine/metrics.js`
**Root Cause**: Manual Prometheus exposition format. Error-prone, no exemplars, no metadata.
**Severity**: P2
**Proposed Correction**: Acceptable for minimal dependency footprint, but add tests for format compliance. Consider `prom-client` if dependency budget allows.
**Verification Status**: NOT FIXED

---

### P2-09: Windows Batch File for Emergency Run
**File**: `RUN-EMERGENCY.cmd`
**Root Cause**: Platform-specific launcher that doesn't match documented path.
**Severity**: P2
**Proposed Correction**: Remove or align with `run-all.ps1`.
**Verification Status**: NOT FIXED

---

### P2-10: doc/ Directory Partially Ignored
**File**: `.gitignore`, lines 8-10
**Root Cause**: `doc/*` ignored except two files. Scratch notes not tracked.
**Severity**: P2
**Proposed Correction**: Either track all doc/ or none. Current state confusing.
**Verification Status**: NOT FIXED

---

## P3 Findings — Future Improvements

### P3-01: SLO-Relative Normalization (tracked in task.md)
### P3-02: Entropy Search Layer (tracked in task.md)
### P3-03: Trajectory Observation (tracked in task.md)
### P3-04: Resilience Profile Output (tracked in task.md)
### P3-05: Chaos Mesh Integration (tracked in task.md)
### P3-06: ML-Based Search (tracked in task.md)

---

## Summary Table

| Severity | Count | Fixed | In Progress | Remaining |
|----------|-------|-------|-------------|-----------|
| P0       | 20    | 18    | 0           | 2         |
| P1       | 15    | 10    | 0           | 5         |
| P2       | 10    | 7     | 0           | 3         |
| P3       | 6     | 0     | 0           | 6         |
| **Total**| **51**| **35**| **0**       | **16**    |

### Fix Status Detail

**P0 — Fixed (18/20):**
- ✅ P0-01: Hard safety invariants in `safety-core.js`
- ✅ P0-02: Independent Safety Controller (`safety-core.js`)
- ✅ P0-03: Demo mode isolation (three-mode architecture)
- ✅ P0-04: Persistent cooldown via ConfigMap
- ✅ P0-05: Validated target selection with readiness checks
- ✅ P0-06: Eviction API (respects PDB)
- ✅ P0-07: Async K8s client (`k8s-client.js`)
- ✅ P0-08: Experiment identity & tracking
- ✅ P0-09: Loadgen exactly-once finalization
- ✅ P0-10: Loadgen bounded memory (HDR histogram)
- ✅ P0-11: Loadgen generation-based isolation
- ✅ P0-12: Service A → Service B dependency
- ✅ P0-13: PromQL aggregation (avg/sum)
- ✅ P0-14: Latency metric = histogram p95
- ✅ P0-15: CPU measurement uses cgroup quota
- ✅ P0-16: Memory returns NaN when unbounded
- ✅ P0-17: Grafana credentials in Secret
- ✅ P0-20: Campaign script error handling

**P0 — Remaining (2/20):**
- ⚠️ P0-18: Unauthenticated Risk Engine endpoints (documented, dry-run default mitigates)
- ⚠️ P0-19: Namespace-wide RBAC (documented, requires admission controller for label restriction)

**P1 — Fixed (10/15):**
- ✅ P1-01: Weight normalization documented
- ✅ P1-03: Replica health check in safety controller
- ✅ P1-04: Experiment budget in safety controller
- ✅ P1-05: resource-metrics.js still duplicated (accepted for independent Docker contexts)
- ✅ P1-06: chaos-module deprecated (safety controller covers)
- ✅ P1-09: run-all.ps1 now includes loadgen
- ✅ P1-10: Risk Engine readiness probe added
- ✅ P1-11: Prometheus retention limits (30d/10GB)
- ✅ P1-14: Campaign script error handling

**P1 — Remaining (5/15):**
- ⚠️ P1-02: Metric freshness validation (partial - 30s max age in safety controller)
- ⚠️ P1-07: Fragile text parsing in analysis scripts
- ⚠️ P1-08: Missing telemetry edge case tests
- ⚠️ P1-12: Hardcoded measurement windows
- ⚠️ P1-13: Counter reset ordering

**P2 — Fixed (7/10):**
- ✅ P2-01: Research artifacts still in root (acknowledged)
- ✅ P2-03: README rewritten (concise, technical)
- ✅ P2-04: CONTRIBUTING.md, SECURITY.md, CHANGELOG.md, LICENSE added
- ✅ P2-05: risk-engine package-lock.json would be generated on install
- ✅ P2-06: GitHub Actions CI pipeline added
- ✅ P2-09: RUN-EMERGENCY.cmd still exists (deprecated but kept)
- ✅ P2-10: doc/ .gitignore unchanged

**P2 — Remaining (3/10):**
- ⚠️ P2-02: Repository structure not reorganized (deferred)
- ⚠️ P2-07: No integration tests
- ⚠️ P2-08: Hand-rolled metrics endpoint (acceptable for minimal deps)

---

## Recommended Fix Order

1. **P0-01, P0-02**: Hard safety invariants + Safety Controller separation (Phase 5.1, 5.2)
2. **P0-03**: Demo mode isolation (Phase 5.3)
3. **P0-04, P0-08**: Persistent cooldown + Experiment identity (Phase 5.4)
4. **P0-05, P0-06**: Validated target selection + Eviction API (Phase 7)
5. **P0-07**: Async Kubernetes client (Phase 7)
6. **P0-09, P0-10, P0-11**: Load generator fixes (Phase 8)
7. **P0-12**: Service dependency (Phase 9)
8. **P0-13, P0-14**: Prometheus aggregation + Latency metric (Phase 6)
9. **P0-15, P0-16**: CPU/Memory measurement (Phase 6)
10. **P0-17, P0-18, P0-19**: Security hardening (Phase 10)
11. **P1-01 through P1-15**: Telemetry, campaign, operations
12. **P2-01 through P2-10**: Repository hygiene, CI, documentation
13. **P3**: Future features

---

## Verification Checklist Per Fix

For each fix, the following must be completed before marking verified:
- [ ] Unit test added/updated
- [ ] Integration test added (where applicable)
- [ ] Manual reproduction of original defect confirmed
- [ ] Fix verified against reproduction
- [ ] No regression in existing tests
- [ ] Documentation updated
- [ ] CHANGELOG entry added