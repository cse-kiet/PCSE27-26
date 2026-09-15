<p align="center">
  <img src="https://img.shields.io/badge/type-Chaos%20Engineering-blue?style=for-the-badge" alt="type"/>
  <img src="https://img.shields.io/badge/status-Prototype%20%2F%20Demo-orange?style=for-the-badge" alt="status"/>
</p>

<h1 align="center">Adaptive Risk-Aware Chaos Engineering Framework</h1>

<p align="center">
  <b>Decide before you destroy.</b> A closed-loop controller that measures live risk, then injects
  failure only when the system is healthy enough to tolerate it.
</p>

<p align="center">
  <img src="https://img.shields.io/badge/Node-20-brightgreen?style=flat-square" alt="node"/>
  <img src="https://img.shields.io/badge/Kubernetes-Minikube-326ce5?style=flat-square" alt="k8s"/>
  <img src="https://img.shields.io/badge/Prometheus-monitoring-e6522c?style=flat-square" alt="prom"/>
  <img src="https://img.shields.io/badge/Grafana-dashboards-orange?style=flat-square" alt="grafana"/>
  <img src="https://img.shields.io/badge/Docker-containers-2496ED?style=flat-square" alt="docker"/>
  <img src="https://img.shields.io/badge/Express-API-000000?style=flat-square" alt="express"/>
  <img src="https://img.shields.io/badge/License-MIT-lightgrey?style=flat-square" alt="license"/>
</p>

---

## What It Is

Most chaos tools inject failure on a schedule and hope the system survives. This framework asks a
smarter question first:

> **"Is the system healthy enough right now to tolerate a fault injection?"**

It watches live metrics, computes a **Resilience Risk Score (RRS)**, classifies the system as
**SAFE / MODERATE / CRITICAL**, and deletes a service pod **only inside a safe window**. Kubernetes
then self-heals. The real contribution is the **explainable decision layer** in front of chaos, not
chaos itself.

---

## Feature Board

| Capability | State | Detail |
|------------|-------|--------|
| Live metrics collection (Prometheus) | SHIPPED | Scrapes every pod of both services every 5s (per-replica series via headless Services) |
| RRS scoring (latency, error, CPU, memory) | SHIPPED | Weighted, configurable, validated to sum to 1 |
| Three-state decision (SAFE / MODERATE / CRITICAL) | SHIPPED | ALLOW / BLOCK (REDUCE & ABORT planned for running-fault control) |
| Controlled pod-delete chaos | SHIPPED | Gated by SAFE + cooldown |
| Configurable failure rate (`FAILURE_RATE`) | SHIPPED | Default 5%, clamped to 0-1 |
| Deterministic demo-safe mode | SHIPPED | `DEMO_SAFE_MODE` feeds fixed safe metrics |
| Fail-closed observability | SHIPPED | Blocks chaos when any metric is missing |
| Scoring unit tests (`node --test`) | SHIPPED | 13 zero-dependency regression tests |
| Kubernetes self-healing | SHIPPED | Native Deployment controller |
| Grafana dashboards | SHIPPED | Provisioned dashboard: state, RRS, chaos outcomes, pod count |
| Gate self-metrics | SHIPPED | Risk engine exposes RRS/state/actions at /metrics |
| Scripted live demo | SHIPPED | `scripts/demo.sh` walks all three behaviours in ~6 min |
| In-cluster load generator | SHIPPED | 4 workers, ~5.6 rps, records status + duration per request |
| Evaluation campaign harness | SHIPPED | `scripts/run-campaign.sh` — 3 scenarios x 3 repeats + ungated arm |
| Adaptive thresholds | PLANNED | Rolling-baseline anomaly gating |
| Second fault primitive | PLANNED | Network latency / CPU stress |
| Decision persistence | PLANNED | Replay & analysis |
| Automated tests + CI | PARTIAL | Unit tests run via `node --test`; no CI pipeline yet |

---

## Architecture

```mermaid
flowchart LR
    subgraph Apps
        A[Service A :3000<br/>API + metrics]
        B[Service B :3001<br/>worker sim]
    end
    A -->|/metrics| P[(Prometheus :9090)]
    B -->|/metrics| P
    P -->|query every 30s| R[Risk Engine :3002]
    R -->|RRS + state| R
    R -->|ALLOW_CHAOS only| K[kubectl delete pod]
    K -->|self-heal| A
    G[(Grafana :3003)] -->|datasource| P
```

## Decision Loop

```mermaid
stateDiagram-v2
    [*] --> Collect: query Prometheus
    Collect --> Score: normalize + RRS
    Score --> SAFE: RRS < 40
    Score --> MODERATE: 40 <= RRS < 70
    Score --> CRITICAL: RRS >= 70
    SAFE --> ALLOW: delete 1 pod
    MODERATE --> BLOCK: no new chaos
    CRITICAL --> BLOCK: no chaos
    ALLOW --> Collect
    BLOCK --> Collect
```

**Risk formula:** `RRS = 0.35·latency + 0.35·errorRate + 0.20·CPU + 0.10·memory`

---

## Quick Start

Full instructions for Windows and Linux are in **[doc/setup.md](doc/setup.md)**.

```bash
# Linux (summary)
minikube start --driver=docker
eval "$(minikube -p minikube docker-env --shell bash)"
docker build -t adaptive-chaos-service-a:local ./service-a
docker build -t adaptive-chaos-service-b:local ./service-b
docker build -t adaptive-chaos-risk-engine:local ./risk-engine
docker build -t adaptive-chaos-loadgen:local ./loadgen
kubectl apply -f ./k8s/prometheus.yaml ./k8s/grafana.yaml ./k8s/services.yaml ./k8s/deployments.yaml ./k8s/loadgen.yaml
kubectl port-forward svc/risk-engine 3002:3002 &
curl -sS http://localhost:3002/decision
```

---

## Presenting It Live

`scripts/demo.sh` walks the system through the three behaviours end to end and restores the cluster
on exit. It is deliberately not the measurement harness — `run-campaign.sh` measures, this one
demonstrates.

```bash
bash scripts/demo.sh                     # ~6 minutes, three narrated phases
DEMO_KEEP_RUNNING=true bash scripts/demo.sh   # leave the load generator up afterwards
```

| Phase | What it does | What to watch for |
|-------|--------------|-------------------|
| 1 — Healthy | `FAILURE_RATE=0.05` | State SAFE, RRS well under 40, a pod deleted, Kubernetes replacing it in ~1-2s |
| 2 — Degraded | `FAILURE_RATE=0.5` | RRS crosses 40 into MODERATE, every cycle blocked, **no pods deleted** |
| 3 — Observability loss | Prometheus scaled to 0 | State UNKNOWN, action `BLOCKED_OBSERVABILITY_LOSS`, still no chaos — the gate fails closed |

The **Grafana dashboard** ("Adaptive Chaos - Risk Gate") is provisioned automatically and shows the
gate's own decisions: current state and RRS, the RRS trace against the 40/70 thresholds, chaos
outcomes per cycle, pod count, and per-pod CPU/memory.

```bash
kubectl port-forward svc/grafana 3003:3000     # http://localhost:3003  (admin / admin)
```

The RRS was previously only readable from the `/decision` JSON; the risk engine now also exposes it
in Prometheus text format at `/metrics`, scraped like any other target.

---

## Reproducing the Evaluation

The paper's campaign is scripted and runs from the repository root. It needs the cluster up with
the manifests applied and the load generator running (the `loadgen` deployment above).

```bash
bash scripts/run-campaign.sh                 # all four arms, ~55 min
bash scripts/run-campaign.sh baseline        # or one arm at a time
python3 scripts/analyze-campaign.py          # numeric summary -> results/summary.json
python3 scripts/make-figures.py              # regenerates the paper's figures
```

Each arm restarts the risk engine so a run's log holds exactly that run's cycles, and resets the
load generator's counters so client-visible outcomes are scoped to the same window. Raw captures
land in `results/`, which is gitignored because it is generated.

---

## How It Compares to Netflix Chaos Monkey

| Dimension | Netflix Chaos Monkey | This Framework |
|-----------|---------------------|----------------|
| Trigger | Random + schedule | Metric-driven risk gate |
| Risk assessment | None (assumes always-safe) | Yes (RRS + state) |
| Environment | Production | Local prototype |
| Explainability | Low | High (every cycle logged) |
| Goal | Prove constant resilience | Avoid injecting during instability |

We are **not** a replacement for Chaos Monkey. We target the pre-production and educational gap where
blind injection is inappropriate, adding a measurable safety gate and full explainability. See
**[doc/score.md](doc/score.md)** for the full comparison and research framing.

---

## Documentation

| Document | Purpose |
|----------|---------|
| [doc/setup.md](doc/setup.md) | Windows + Linux setup, teardown, troubleshooting |
| [doc/project_timeline.md](doc/project_timeline.md) | Status tracker and flagged bugs |
| [doc/score.md](doc/score.md) | Research paper strategy and Chaos Monkey analysis |
| [doc/PROJECT_DESCRIPTION.md](doc/PROJECT_DESCRIPTION.md) | Full concept and step-by-step flow |

---

## Security Note

Grafana ships with hardcoded `admin/admin` in `k8s/grafana.yaml`. This is **demo-only**. Never deploy
to a shared or production cluster without replacing credentials and adding auth on the Risk Engine API.
