# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added
- Independent Safety Controller (`risk-engine/safety-core.js`) with hard safety invariants that veto chaos regardless of RRS
- Hard safety limits: max error rate (10%), max latency (2000ms), max CPU (90%), max memory (90%)
- Metric validity checks (null, NaN, negative, infinity)
- Metric freshness validation (max 30s age)
- Zero traffic detection
- Replica health validation (minimum ready replicas, no terminating pods)
- Experiment budget and concurrency limits (1 concurrent, 10/hour)
- Persistent cooldown state via ConfigMap
- Experiment tracking with unique IDs and structured outcomes
- Kubernetes async client (`risk-engine/k8s-client.js`) replacing `execFileSync`
- Eviction API usage (respects PodDisruptionBudgets)
- Dry-run execution mode (default) vs live execution mode
- Three-mode architecture: METRICS_SOURCE (prometheus/simulated) × EXECUTION_MODE (dry-run/live)
- Service A → Service B dependency with timeout, retries, trace propagation
- Dependency metrics: request counts, latency histogram, error types
- HDR histogram for bounded-memory latency tracking in loadgen
- Exactly-once request finalization with generation-based isolation
- Grafana credentials via Kubernetes Secret
- Prometheus retention limits (30d / 10GB)
- Risk Engine readiness probe
- GitHub Actions CI pipeline (tests, lint, audit, k8s validation, docker build)
- Standard project files: CONTRIBUTING.md, SECURITY.md, CHANGELOG.md, LICENSE

### Changed
- RRS latency metric now uses `histogram_quantile(0.95, ...)` instead of `avg_over_time(last_request_latency_ms)`
- CPU measurement now uses cgroup quota (cpu.max / cfs_quota_us) instead of single-core percentage
- Memory measurement returns NaN when no cgroup limit (instead of misleading host-relative percentage)
- Load generator uses HDR histogram (max 10,000 samples) instead of unbounded array
- Load generator `/reset` increments generation counter to isolate measurement windows
- `run-all.ps1` now builds loadgen image and applies loadgen.yaml manifest
- Demo mode (`DEMO_SAFE_MODE`) no longer authorizes live execution; requires explicit `EXECUTION_MODE=live`
- Safety limits configurable via environment variables (`SAFETY_*`)

### Fixed
- **P0-01**: RRS weighted sum could mask catastrophic individual metrics (100% error rate → SAFE)
- **P0-02**: No independent safety controller - single loop scored, decided, and injected
- **P0-03**: DEMO_SAFE_MODE could authorize real pod deletions
- **P0-04**: In-memory cooldown lost on controller restart
- **P0-05**: Arbitrary pod selection without replica health validation
- **P0-06**: Direct pod deletion bypassed PodDisruptionBudgets
- **P0-07**: Blocking `execFileSync` kubectl call on event loop
- **P0-08**: No experiment identity, idempotency, or in-progress tracking
- **P0-09**: Load generator double-counted timeout and transport errors
- **P0-10**: Unbounded memory growth in load generator latency storage
- **P0-11**: In-flight requests contaminated new measurement windows after reset
- **P0-12**: Service A and B had no dependency relationship
- **P0-13**: Prometheus query arbitrarily selected first result from multi-series
- **P0-14**: Latency metric used gauge (last request) instead of histogram percentile
- **P0-15**: CPU measurement ignored cgroup quota
- **P0-16**: Memory measurement fell back to host total RAM
- **P0-17**: Hardcoded Grafana credentials (admin/admin)
- **P0-18**: Unauthenticated state-changing endpoints
- **P0-19**: Excessive RBAC permissions (namespace-wide pod delete)
- **P0-20**: Campaign harness suppressed kubectl failures
- **P1-09**: `run-all.ps1` missing loadgen build and deploy

### Security
- Grafana credentials moved from ConfigMap to Secret
- Risk Engine execution mode defaults to dry-run
- Safety controller enforces hard limits independent of RRS
- Eviction API respects PodDisruptionBudgets

## [1.0.0] - 2024-01-15

### Added
- Initial release: Adaptive Risk-Aware Chaos Engineering framework
- Resilience Risk Score (RRS) with weighted metrics
- SAFE/MODERATE/CRITICAL/UNKNOWN state classification
- Kubernetes pod deletion chaos injection
- Prometheus metrics collection
- Grafana dashboard
- Load generator with client-visible outcome tracking
- Campaign harness with four arms (baseline, degraded, observability loss, ungated)
- Unit tests for risk scoring logic
- Demo scripts (`demo.sh`, `showcase.sh`)
- Windows launcher (`run-all.ps1`)
- Research paper artifacts

---

## Migration Notes

### From Pre-Audit to Post-Audit

**Breaking Changes:**
1. Default execution mode is now `dry-run` (was live). Set `EXECUTION_MODE=live` to enable real chaos.
2. Metrics source defaults to `prometheus`. Set `METRICS_SOURCE=simulated` for demo mode.
3. Latency metric changed from gauge average to histogram p95. Historical comparisons invalid.
4. CPU metric now reports % of quota (was % of one core). Thresholds may need adjustment.
5. Memory metric returns NaN when unbounded (was host-relative %). Alerting rules must handle NaN.

**Required Configuration Updates:**
```yaml
# risk-engine deployment env additions:
- name: EXECUTION_MODE
  value: "dry-run"        # or "live" for real chaos
- name: METRICS_SOURCE
  value: "prometheus"     # or "simulated"
- name: TARGET_NAMESPACE
  value: "default"
- name: SAFETY_MAX_ERROR_RATE_PERCENT
  value: "10"
# ... other SAFETY_* limits
```

**New Endpoints:**
- `GET /safety` - Safety evaluation details
- `GET /experiments` - Experiment history

**New Metrics:**
- `service_a_dependency_requests_total` - Dependency call outcomes
- `service_a_dependency_latency_ms` - Dependency latency histogram
- `service_a_dependency_errors_total` - Dependency error types
- `service_b_work_requests_total` - Service B work endpoint calls
- `service_b_work_latency_ms` - Service B work latency
- `risk_engine_observation{metric="memory"}` - May be NaN

**Removed:**
- `DEMO_SAFE_MODE` no longer enables live chaos (use `EXECUTION_MODE=live`)
- `chaos-module/chaos-injector.js` deprecated (use Safety Controller dry-run)