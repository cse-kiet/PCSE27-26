# Entropy Chaos — Adaptive Risk-Aware Chaos Engineering

A chaos engineering framework that **decides before it destroys**. Instead of injecting failures on a schedule, it observes live system metrics, computes a Resilience Risk Score (RRS), and only authorizes fault injection when the system is demonstrably healthy.

## The Problem

Most chaos tools inject failure on a fixed schedule and trust the system to survive. This framework asks a different question first:

> **"Is the system healthy enough, right now, to tolerate a fault injection?"**

It watches live metrics, computes an RRS, classifies the system as **SAFE / MODERATE / CRITICAL / UNKNOWN**, and deletes a service pod **only inside a safe window**. Kubernetes then self-heals. When observability itself is degraded, it refuses to inject — the gate **fails closed**.

The contribution is the **explainable decision layer in front of chaos**, not chaos itself.

## Architecture

```
┌─────────────┐     ┌─────────────┐     ┌─────────────┐
│  Load Gen   │────▶│  Service A  │────▶│  Service B  │
│  (4 workers, │     │  (2 replicas)│     │  (1 replica)│
│   ~5.6 RPS) │     └──────┬──────┘     └─────────────┘
└─────────────┘            │
                           │ /metrics (every 5s)
                           ▼
                    ┌─────────────┐
                    │ Prometheus  │
                    │  (scrapes   │
                    │  all pods)  │
                    └──────┬──────┘
                           │ PromQL (every 30s)
                           ▼
                    ┌─────────────┐
                    │ Risk Engine │
                    │             │
                    │ 1. Collect  │
                    │    metrics  │
                    │ 2. Compute  │
                    │    RRS      │
                    │ 3. Safety   │
                    │    check    │
                    │ 4. Decide   │
                    └──────┬──────┘
                           │ ALLOW_CHAOS
                           ▼
                    ┌─────────────┐
                    │ Kubernetes  │
                    │   API       │
                    │ (Eviction   │
                    │  subresource)│
                    └─────────────┘
```

## Components

| Component | Port | Role |
|-----------|------|------|
| `service-a` | 3000 | Subject under test. Simulated latency + configurable failure rate. Calls Service B as dependency. |
| `service-b` | 3001 | Dependency service. `/work` endpoint with idempotent operations. |
| `risk-engine` | 3002 | Decision layer. Queries Prometheus, scores, runs safety checks, executes evictions. |
| `loadgen` | 3005 | In-cluster client. 4 workers, ~5.6 RPS, records HTTP status & duration per request. |
| Prometheus | 9090 | Scrapes every pod + risk-engine. |
| Grafana | 3000 | Provisioned dashboard: state, RRS trace, chaos outcomes, pod health. |

## Safety Model

**Two-layer authorization:**

1. **RRS (Resilience Risk Score)** — Comparative risk assessment
   ```
   RRS = 0.35 × latency_p95 + 0.35 × error_rate + 0.20 × cpu_quota_pct + 0.10 × memory_pct
   ```
   - `SAFE` (RRS < 40) → `ALLOW_CHAOS` candidate
   - `MODERATE` (40 ≤ RRS < 70) → `BLOCK_CHAOS`
   - `CRITICAL` (RRS ≥ 70) → `BLOCK_CHAOS`
   - `UNKNOWN` (missing metrics) → `BLOCK_CHAOS`

2. **Hard Safety Invariants** — Absolute vetoes (independent of RRS)
   - Error rate > 10% → **BLOCK**
   - Latency p95 > 2000ms → **BLOCK**
   - CPU > 90% of quota → **BLOCK**
   - Memory > 90% of limit → **BLOCK**
   - Stale metrics (>30s) → **BLOCK**
   - < 2 ready replicas → **BLOCK**
   - Pod terminating → **BLOCK**
   - Experiment in progress → **BLOCK**
   - Budget exhausted (10/hr) → **BLOCK**
   - Cooldown active (90s) → **BLOCK**
   - Previous experiment not recovered → **BLOCK**
   - Target/namespace/workload not authorized → **BLOCK**
   - PDB blocks eviction → **BLOCK**

**Hard invariants take precedence over RRS.** A system with 100% error rate but low latency/CPU/memory is **BLOCKED**, not SAFE.

## Execution Modes

| METRICS_SOURCE | EXECUTION_MODE | Behavior |
|----------------|----------------|----------|
| `prometheus` | `dry-run` (default) | Real metrics, simulated eviction (logs only) |
| `prometheus` | `live` | Real metrics, real eviction via K8s API |
| `simulated` | `dry-run` | Fake metrics, simulated eviction |
| `simulated` | `live` | **Blocked** — fake metrics cannot authorize real destruction |

**Default installation runs in `dry-run` mode.** Explicit opt-in required for live chaos.

## Quick Start

### Prerequisites

- Docker
- kubectl
- Minikube (or any Kubernetes cluster)

### Deploy

```bash
# Start cluster
minikube start --driver=docker
eval "$(minikube -p minikube docker-env --shell bash)"

# Build images
docker build -t adaptive-chaos-service-a:local   ./service-a
docker build -t adaptive-chaos-service-b:local   ./service-b
docker build -t adaptive-chaos-risk-engine:local ./risk-engine
docker build -t adaptive-chaos-loadgen:local     ./loadgen

# Deploy manifests
kubectl apply -f ./k8s/prometheus.yaml -f ./k8s/grafana.yaml \
              -f ./k8s/services.yaml   -f ./k8s/deployments.yaml \
              -f ./k8s/loadgen.yaml

# Wait for rollouts
for d in service-a service-b risk-engine prometheus grafana loadgen; do
  kubectl rollout status deployment/$d --timeout=180s
done

# Start traffic (REQUIRED - gate fails closed without metrics)
kubectl scale deployment/loadgen --replicas=1
```

### Verify

```bash
# Check gate decision
kubectl exec deploy/risk-engine -- wget -qO- http://localhost:3002/decision

# Expected healthy output:
# {
#   "systemState": "SAFE",
#   "decision": "ALLOW_CHAOS",
#   "chaosAction": "DRY_RUN_WOULD_DELETE:service-xxx",
#   "safetyEvaluation": { "allowed": true, "reasons": [] }
# }
```

### Access Dashboards

```bash
# Grafana (admin / check grafana-credentials secret)
kubectl port-forward svc/grafana 3003:3000
# Open http://localhost:3003 → "Adaptive Chaos - Risk Gate"

# Prometheus
kubectl port-forward svc/prometheus 9090:9090

# Loadgen stats
kubectl port-forward svc/loadgen 3005:3005
curl http://localhost:3005/stats
```

### Run Demo

```bash
# Narrated 3-phase demonstration (healthy → degraded → observability loss)
bash scripts/demo.sh

# Or full cold-start showcase
bash scripts/showcase.sh
```

## Configuration

### Risk Engine (via deployment env)

| Variable | Default | Description |
|----------|---------|-------------|
| `EXECUTION_MODE` | `dry-run` | `dry-run` or `live` |
| `METRICS_SOURCE` | `prometheus` | `prometheus` or `simulated` |
| `TARGET_NAMESPACE` | `default` | Target namespace |
| `CHAOS_TARGET_LABEL` | `app=service-a` | Pod selector for chaos |
| `CHECK_INTERVAL_MS` | `30000` | Control loop interval |
| `CHAOS_COOLDOWN_MS` | `90000` | Minimum time between experiments |
| `SAFETY_MAX_ERROR_RATE_PERCENT` | `10` | Hard error rate limit |
| `SAFETY_MAX_LATENCY_MS` | `2000` | Hard latency limit |
| `SAFETY_MAX_CPU_PERCENT` | `90` | Hard CPU limit |
| `SAFETY_MAX_MEMORY_PERCENT` | `90` | Hard memory limit |
| `SAFETY_MIN_REPLICAS_READY` | `2` | Minimum healthy replicas |
| `SAFETY_EXPERIMENT_BUDGET_PER_HOUR` | `10` | Max experiments/hour |
| `ALLOWED_SELECTORS` | `app=service-a` | Comma-separated allowed targets |
| `ALLOWED_NAMESPACES` | `default` | Comma-separated allowed namespaces |

### Service A (via deployment env)

| Variable | Default | Description |
|----------|---------|-------------|
| `FAILURE_RATE` | `0.05` | Local simulated failure rate (0-1) |
| `SERVICE_B_URL` | `http://service-b:3001` | Dependency endpoint |
| `DEPENDENCY_TIMEOUT_MS` | `2000` | Dependency call timeout |
| `DEPENDENCY_MAX_RETRIES` | `2` | Retry attempts for dependency |
| `DEPENDENCY_RETRY_DELAY_MS` | `100` | Delay between retries |

### Load Generator (via deployment env)

| Variable | Default | Description |
|----------|---------|-------------|
| `TARGET_URL` | `http://service-a:3000/api` | Target endpoint |
| `WORKERS` | `4` | Concurrent workers |
| `TARGET_RPS` | `5.6` | Aggregate request rate |
| `REQUEST_TIMEOUT_MS` | `5000` | Per-request timeout |
| `MAX_LATENCY_SAMPLES` | `10000` | Histogram reservoir size |

## Testing

```bash
# Unit tests (no cluster required)
cd risk-engine && npm test    # 51 tests
cd loadgen && npm test        # 7 tests

# Syntax check
find . -name "*.js" -not -path "./node_modules/*" | xargs -I {} node --check {}

# Kubernetes manifest validation
kubeconform -strict ./k8s/*.yaml

# Dependency audit
cd risk-engine && npm audit
cd ../service-a && npm audit
cd ../service-b && npm audit
cd ../loadgen && npm audit
```

## Campaign Evaluation

Reproduce the four-arm evaluation:

```bash
# Run all arms (~55 min)
bash scripts/run-campaign.sh

# Or individual arms
bash scripts/run-campaign.sh baseline
bash scripts/run-campaign.sh degraded
bash scripts/run-campaign.sh obs-loss
bash scripts/run-campaign.sh ungated

# Analyze results
python3 scripts/analyze-campaign.py results/

# Generate figures
python3 scripts/make-figures.py results/
```

## Security

- **Default is dry-run** — No real pod deletion without explicit `EXECUTION_MODE=live`
- **Least-privilege RBAC** — Risk Engine SA only has pod get/list/watch/delete in target namespace
- **Eviction API** — Respects PodDisruptionBudgets
- **Grafana credentials** — Stored in Kubernetes Secret (not ConfigMap)
- **No public exposure** — All services use ClusterIP; no Ingress/LB by default
- **No authentication on Risk Engine API** — Intended for trusted cluster-internal use only

See [SECURITY.md](SECURITY.md) for full threat model and hardening guidance.

## Limitations

- Single-namespace RBAC (label-based restriction requires admission controller)
- No mTLS between components (add Istio/Linkerd for production)
- No audit logging beyond stdout (add Kubernetes audit policy)
- Demo Grafana password must be changed before shared deployment
- Safety limits are illustrative defaults — calibrate for your SLOs

## Project Structure

```
entropy_chaos/
├── risk-engine/          # Decision layer
│   ├── index.js          # Control loop, HTTP endpoints
│   ├── risk-core.js      # Pure RRS scoring (tested)
│   ├── safety-core.js    # Pure safety invariants (tested)
│   ├── k8s-client.js     # Async K8s API client
│   ├── metrics.js        # Prometheus exposition
│   └── test/             # 51 unit tests
├── service-a/            # Subject under test
├── service-b/            # Dependency service
├── loadgen/              # In-cluster client
├── chaos-module/         # Legacy CLI injector (deprecated)
├── k8s/                  # Kubernetes manifests
├── scripts/              # Demo, campaign, utility scripts
├── docs/
│   └── AUDIT_REPORT.md   # Engineering audit findings
├── doc/
│   ├── description.md    # Current state documentation
│   └── task.md           # Forward work backlog
├── .github/workflows/    # CI pipeline
├── CONTRIBUTING.md
├── SECURITY.md
├── CHANGELOG.md
└── LICENSE
```

## License

MIT License — see [LICENSE](LICENSE) for details.