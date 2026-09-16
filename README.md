<p align="center">
  <img src="https://img.shields.io/badge/type-Chaos%20Engineering-blue?style=for-the-badge" alt="type"/>
  <img src="https://img.shields.io/badge/status-Prototype%20%2F%20Demo-orange?style=for-the-badge" alt="status"/>
</p>

```
  ╔═══════════════════════════════════════════════════════════════════════════╗
  ║                                                                           ║
  ║             A D A P T I V E   R I S K - A W A R E   C H A O S             ║
  ║                                                                           ║
  ║                           E N G I N E E R I N G                           ║
  ║                                                                           ║
  ║                        Decide before you destroy.                         ║
  ║                                                                           ║
  ╚═══════════════════════════════════════════════════════════════════════════╝
```

<p align="center">
  <img src="https://img.shields.io/badge/Node-20-brightgreen?style=flat-square" alt="node"/>
  <img src="https://img.shields.io/badge/Kubernetes-Minikube-326ce5?style=flat-square" alt="k8s"/>
  <img src="https://img.shields.io/badge/Prometheus-monitoring-e6522c?style=flat-square" alt="prom"/>
  <img src="https://img.shields.io/badge/Grafana-dashboards-orange?style=flat-square" alt="grafana"/>
  <img src="https://img.shields.io/badge/Docker-containers-2496ED?style=flat-square" alt="docker"/>
  <img src="https://img.shields.io/badge/tests-13%20passing-success?style=flat-square" alt="tests"/>
  <img src="https://img.shields.io/badge/License-MIT-lightgrey?style=flat-square" alt="license"/>
</p>

---

## The Question

Most chaos tools inject failure on a schedule and trust the system to survive. This framework asks a
different question first:

```
        ┌─────────────────────────────────────────────────────────────┐
        │                                                             │
        │   "Is the system healthy enough, RIGHT NOW, to tolerate     │
        │    a fault injection?"                                      │
        │                                                             │
        └─────────────────────────────────────────────────────────────┘
```

It watches live metrics, computes a **Resilience Risk Score (RRS)**, classifies the system as
**SAFE / MODERATE / CRITICAL / UNKNOWN**, and deletes a service pod **only inside a safe window**.
Kubernetes then self-heals. When observability itself is degraded, it refuses to inject — the gate
**fails closed**.

The contribution is the **explainable decision layer in front of chaos**, not chaos itself.

---

## The Control Loop

```
  ┌────────────────────────────────────────────────────────────────────────────┐
  │  Load generator  ──▶  5.6 req/s  ──▶  Service A   (2 replicas)             │
  │    4 workers                            Service B   (:3001)                │
  └───────────────────────┬────────────────────────────────────────────────────┘
                          │  /metrics   (every pod, every 5 s)
                          ▼
  ┌───────────────────────┴────────────────────────────────────────────────────┐
  │  Prometheus   :9090                                                        │
  │    scrapes every pod of both services, every 5 s                           │
  └─────────────────┬───────────────────────────────────────┬──────────────────┘
                    │  PromQL, every 30 s
                                                            ▲  /metrics (gate)
                    ▼
                                                            │  RRS + state
  ┌─────────────────┴───────────────────────────────────────┴──────────────────┐
  │  Risk Engine   :3002                                                       │
  │                                                                            │
  │    latency + error rate + CPU + memory  ──▶  RRS  ──▶  state               │
  │    ALLOW_CHAOS only when SAFE and the cooldown has expired                 │
  └───────────────────────────────────────────┬────────────────────────────────┘
                                              │  ALLOW_CHAOS
                                              ▼
  ┌───────────────────────────────────────────┴────────────────────────────────┐
  │  Kubernetes API   —   delete one Service A pod                             │
  │    the Deployment controller recreates it, ~1-2 s                          │
  └────────────────────────────────────────────────────────────────────────────┘
```

---

## The Risk Model

Four signals are sampled every cycle, normalized onto one 0-100 scale, and combined:

```
   RRS  =  0.35 · latency  +  0.35 · error rate  +  0.20 · CPU  +  0.10 · memory
           ╰──────────────╯   ╰────────────────╯   ╰────────╯   ╰─────────────╯
            user-visible, equally dominant        leading indicators, lower weight
```

| Signal | Raw unit | Normalization | Why |
|--------|----------|---------------|-----|
| Latency | ms | `min(L / 10, 100)` | 0-1000 ms maps onto 0-100 |
| Error rate | % | `min(2E, 100)` | saturates at 50%, so a 5% baseline reads as a low 10 |
| CPU | % | passthrough | already 0-100, capped |
| Memory | % | passthrough | measured against the container's cgroup limit, not host RAM |

Weights are environment-tunable (`W1`..`W4`) and validated: a set that is non-numeric, negative, or
does not sum to one is rejected in favour of the defaults rather than silently shifting the
thresholds.

### Decision Policy

```
     RRS < 40         40 ≤ RRS < 70          RRS ≥ 70           no metric
  ┌──────────────┐      ┌──────────────┐      ┌──────────────┐      ┌──────────────┐
  │     SAFE     │      │   MODERATE   │      │   CRITICAL   │      │   UNKNOWN    │
  └──────┬───────┘      └──────┬───────┘      └──────┬───────┘      └──────┬───────┘
         │                     │                     │                     │
         ▼                     ▼                     ▼                     ▼
   ALLOW_CHAOS         BLOCK_CHAOS         BLOCK_CHAOS         BLOCK_CHAOS
    + cooldown                                                (fail closed)
```

A SAFE verdict is necessary but not sufficient: the cooldown must have expired too, so the platform
has at least 90 s to self-heal and the metrics have time to settle between experiments.

Every cycle is logged with its full inputs — raw metrics, normalized metrics, RRS, state, decision,
and the resulting action (`DELETED_POD:...`, `SKIPPED_COOLDOWN`, `BLOCKED_OBSERVABILITY_LOSS`). Any
decision can be recomputed by hand from its own record. That is a deliberate rejection of learned
scoring: the gate must be auditable.

---

## Measured Behaviour

Four arms, three repeats of eight control cycles each, driven by an in-cluster load generator that
records the HTTP status and duration of every request. Reproduce with `scripts/run-campaign.sh`.

```
                       Baseline      Degraded     Degraded      Obs. loss
                       (gated)       (gated)      (ungated)     (gated)
   ─────────────────────────────────────────────────────────────────────────
   States              100% SAFE     100% MOD       n/a         100% UNKNOWN
   RRS mean (range)    20.2          51.2           n/a         n/a
                       (15.8-23.5)   (45.9-54.9)

   Pods deleted        3.0/run       0.0           3.0/run      0.0
   Cooldown skips      5.0/run       0.0           n/a          0.0
   Blocked             0.0           8.0/run       n/a          8.0/run
   ─────────────────────────────────────────────────────────────────────────
   Requests            1290          1289          1289         1289
   Failure rate (%)    5.5           50.3          49.0         5.8
   Transport errors    4.3           0.0           3.7          0.0
```

Reading it:

- **Baseline** — the gate admits chaos, deletes three pods per run, and Kubernetes replaces each
  within 1-2 s. Note that even here injections cost ~4.3 client-visible transport errors: chaos is
  never free, which is exactly why the decision to spend it should be deliberate.
- **Degraded** — the same pods survive every cycle and RRS sits above 40. The gate spends nothing
  while the system is in trouble.
- **Degraded, ungated** — a schedule-driven arm injecting at the same 90 s cadence pays that cost
  under the worst possible conditions: 3.7 transport errors per run against zero for the gated arm,
  and buys no additional signal.
- **Observability loss** — the services stay healthy (5.8% client failure rate) yet every cycle
  records UNKNOWN and blocks. The gate declines to assume health it cannot observe.

---

## Architecture

```
  adaptive-chaos/
  ├── service-a/                  user-facing API; configurable latency + failure
  │   ├── index.js                Express server, counters, latency gauge
  │   └── resource-metrics.js     cgroup-aware CPU/memory sampling
  ├── service-b/                  background worker simulation
  ├── risk-engine/                the decision layer
  │   ├── index.js                evaluate-act loop (30 s); /health /decision
  │   ├── risk-core.js            pure scoring + decision math, no I/O
  │   ├── metrics.js              Prometheus exposition of the gate's verdicts
  │   └── test/                   13 regression tests, zero dependencies
  ├── loadgen/                    in-cluster client: 4 workers, records each request
  ├── chaos-module/               standalone CLI for one manual injection
  ├── k8s/
  │   ├── deployments.yaml        services, risk engine, RBAC (pods only)
  │   ├── services.yaml           ClusterIP + headless Services (per-pod discovery)
  │   ├── prometheus.yaml         scrape config: per-pod services + the gate
  │   ├── grafana.yaml            datasource + provisioned dashboard
  │   └── loadgen.yaml            the client
  ├── scripts/
  │   ├── demo.sh                 narrated 3-phase walkthrough for presentations
  │   ├── run-campaign.sh         the evaluation harness
  │   ├── analyze-campaign.py     campaign results -> summary.json
  │   ├── make-figures.py         regenerates the paper's figures
  │   ├── make-architecture.py    regenerates the architecture diagram
  │   └── run-all.ps1             Windows one-click launcher
  └── paper.tex                   the paper source
```

### Capabilities

| Capability | State | Detail |
|------------|-------|--------|
| Live metrics collection | SHIPPED | Every pod scraped individually via headless Services |
| RRS scoring | SHIPPED | Weighted, configurable, validated to sum to 1 |
| Three-state decision | SHIPPED | SAFE / MODERATE / CRITICAL, plus UNKNOWN for lost observability |
| Controlled pod-delete chaos | SHIPPED | Gated by SAFE + cooldown |
| Fail-closed observability | SHIPPED | Blocks chaos when any input metric is missing |
| Least-privilege RBAC | SHIPPED | Namespaced Role: get/list/watch/delete on pods only |
| Gate self-metrics | SHIPPED | RRS, state and chaos counters exposed at `/metrics` |
| Grafana dashboard | SHIPPED | Provisioned: state, RRS trace, chaos outcomes, pod count |
| Scoring unit tests | SHIPPED | 13 zero-dependency regression tests |
| Live demo script | SHIPPED | `scripts/demo.sh`, three narrated phases |
| Campaign harness | SHIPPED | Four arms, three repeats, client-visible outcomes |
| Adaptive thresholds | ROADMAP | Rolling-baseline anomaly gating in place of fixed constants |
| Additional fault primitives | ROADMAP | Network latency, CPU stress — extends beyond pod deletion |
| Decision persistence | ROADMAP | In-engine history for replay and weight tuning |
| CI pipeline | ROADMAP | Automated build, test and audit gate |

---

## Quick Start

### Prerequisites

| Tool | Minimum | Used for |
|------|---------|----------|
| Docker | latest stable | Container runtime and image builds |
| Node.js | 20 LTS | Running the services locally (optional) |
| kubectl | latest stable | Talking to the cluster |
| Minikube | latest stable | Local single-node Kubernetes |
| Git | any recent | Version control |

<details>
<summary><b>Windows</b> — install with winget, then run the one-click launcher</summary>

```powershell
winget install -e --id Docker.DockerDesktop
winget install -e --id OpenJS.NodeJS.LTS
winget install -e --id Kubernetes.kubectl
winget install -e --id Kubernetes.minikube
```

Close and reopen PowerShell so the PATH updates, then:

```powershell
minikube start --driver=docker
minikube -p minikube docker-env --shell powershell | Invoke-Expression

docker build -t adaptive-chaos-service-a:local   .\service-a
docker build -t adaptive-chaos-service-b:local   .\service-b
docker build -t adaptive-chaos-risk-engine:local .\risk-engine
docker build -t adaptive-chaos-loadgen:local     .\loadgen

kubectl apply -f .\k8s\prometheus.yaml
kubectl apply -f .\k8s\grafana.yaml
kubectl apply -f .\k8s\services.yaml
kubectl apply -f .\k8s\deployments.yaml
kubectl apply -f .\k8s\loadgen.yaml
kubectl get pods -w
```

Or run `RUN-EMERGENCY.cmd`, which does all of the above and opens the port-forwards for you.
Optional flags: `-SkipBuild`, `-NoDashboard`.

</details>

<details>
<summary><b>Linux</b> — Debian/Ubuntu</summary>

```bash
sudo apt-get update && sudo apt-get install -y docker.io
sudo usermod -aG docker $USER          # then re-login

curl -LO https://dl.k8s.io/release/$(curl -sL https://dl.k8s.io/release/stable.txt)/bin/linux/amd64/kubectl
sudo install -m 0755 kubectl /usr/local/bin/kubectl

curl -LO https://storage.googleapis.com/minikube/releases/latest/minikube-linux-amd64
sudo install -m 0755 minikube-linux-amd64 /usr/local/bin/minikube

curl -fsSL https://deb.nodesource.com/setup_20.x | sudo -E bash -
sudo apt-get install -y nodejs
```

Then:

```bash
minikube start --driver=docker
eval "$(minikube -p minikube docker-env --shell bash)"

docker build -t adaptive-chaos-service-a:local   ./service-a
docker build -t adaptive-chaos-service-b:local   ./service-b
docker build -t adaptive-chaos-risk-engine:local ./risk-engine
docker build -t adaptive-chaos-loadgen:local     ./loadgen

kubectl apply -f ./k8s/prometheus.yaml -f ./k8s/grafana.yaml \
              -f ./k8s/services.yaml   -f ./k8s/deployments.yaml \
              -f ./k8s/loadgen.yaml

kubectl rollout status deployment/service-a --timeout=180s
```

`imagePullPolicy: Never` means the images must be built inside Minikube's Docker daemon — that is
what the `eval "$(minikube docker-env)"` line arranges.

</details>

### Port Forwards

| Component | Command | URL |
|-----------|---------|-----|
| Risk Engine | `kubectl port-forward svc/risk-engine 3002:3002` | http://localhost:3002/decision |
| Grafana | `kubectl port-forward svc/grafana 3003:3000` | http://localhost:3003 |
| Prometheus | `kubectl port-forward svc/prometheus 9090:9090` | http://localhost:9090 |
| Service A | `kubectl port-forward svc/service-a 3000:3000` | http://localhost:3000/api |

Grafana is forwarded on 3003 to avoid colliding with Service A on 3000. Login is `admin` / `admin`
(demo only — see the security note below).

### Watch It Decide

```bash
# the controller's verdict, as JSON
curl -sS http://localhost:3002/decision

# its own metrics, in Prometheus format
curl -sS http://localhost:3002/metrics

# the decision stream, live
kubectl logs deployment/risk-engine -f
```

Every 30 s you will see the raw metrics, the RRS, the classified state, the decision and the action
taken.

---

## Presenting It Live

`scripts/demo.sh` walks the three behaviours end to end and restores the cluster on exit. It is
deliberately not the measurement harness — `run-campaign.sh` measures, this one demonstrates.

```bash
bash scripts/demo.sh                            # ~6 minutes, three narrated phases
DEMO_KEEP_RUNNING=true bash scripts/demo.sh     # leave the load generator up afterwards
```

```
  ┌─────────────────────────────────────────────────────────────────────────┐
  │  PHASE 1   HEALTHY        FAILURE_RATE=0.05                             │
  │            → state SAFE, RRS well under 40, a pod deleted,              │
  │              Kubernetes replacing it in ~1-2 s                          │
  ├─────────────────────────────────────────────────────────────────────────┤
  │  PHASE 2   DEGRADED       FAILURE_RATE=0.5                              │
  │            → RRS crosses 40 into MODERATE, every cycle blocked,         │
  │              NO pods deleted                                            │
  ├─────────────────────────────────────────────────────────────────────────┤
  │  PHASE 3   OBS. LOSS      Prometheus scaled to zero                     │
  │            → state UNKNOWN, action BLOCKED_OBSERVABILITY_LOSS,          │
  │              still no chaos — the gate fails closed                     │
  └─────────────────────────────────────────────────────────────────────────┘
```

The **Grafana dashboard** ("Adaptive Chaos - Risk Gate") is provisioned automatically: current
state and RRS, the RRS trace against the 40/70 thresholds, chaos outcomes per cycle, pods ready,
and per-pod CPU and memory.

---

## Reproducing the Evaluation

```bash
bash scripts/run-campaign.sh                 # all four arms, ~55 min
bash scripts/run-campaign.sh baseline        # or one arm at a time
python3 scripts/analyze-campaign.py          # summary -> results/summary.json
python3 scripts/make-figures.py              # regenerates the paper's figures
```

Each arm restarts the risk engine so a run's log holds exactly that run's cycles, and resets the
load generator's counters so client-visible outcomes are scoped to the same window. Raw captures
land in `results/`, which is generated and therefore not version controlled.

---

## How It Compares

| Dimension | Schedule-based tools | Guardrailed platforms | This framework |
|-----------|---------------------|----------------------|----------------|
| Trigger | Random / schedule | Policy or SLO | Live RRS gate |
| Risk assessment | None — assumes constant resilience | Yes, requires SLO infrastructure | Yes, from metrics already present |
| Explainability | Low | Platform-internal | Every decision recomputed from its logged inputs |
| Footprint | Small | Operator, CRDs, agents | One small controller |
| Fits | Production with deep redundancy | Organisations with SRE tooling | Pre-production, educational, research |

---

## Security Notes

- Grafana ships with hardcoded `admin` / `admin` in `k8s/grafana.yaml`. **Demo only** — never deploy
  to a shared or production cluster without replacing the credentials.
- The Risk Engine's API has no authentication. It is intended for a local, single-user cluster.
- The controller runs under a dedicated ServiceAccount bound to a namespaced Role granting only
  `get`, `list`, `watch` and `delete` on pods. It can terminate pods and touch nothing else.
- The gate's `/metrics` endpoint is hand-rolled rather than delegated to a metrics library: this is
  the one process holding pod-delete permission, so each dependency it does not take is one that
  cannot be turned against the cluster.

---

## Troubleshooting

| Symptom | Check |
|---------|-------|
| `minikube` / `docker` not recognised | Reopen the shell so the PATH updates; verify with `--version` |
| Pods stuck in `ImagePullBackOff` | Images must be built inside Minikube's daemon — re-run the `minikube docker-env` line |
| Prometheus shows no data | Confirm targets are up in the Prometheus UI; check the services are `Running` |
| Risk Engine cannot delete a pod | Verify the RBAC in `deployments.yaml` is applied and `risk-engine-sa` is attached |
| Decisions always BLOCK, state UNKNOWN | No traffic means no metrics. Start the load generator: `kubectl scale deployment/loadgen --replicas=1` |
| RRS reads NaN on the dashboard | Same cause as above — an idle system is unobservable, and the gate correctly fails closed |

---

## License

MIT.
