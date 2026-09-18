# Adaptive Risk-Aware Chaos Engineering — Current State

**What exists in this repository today.** For forward-looking work — what the project would
do next — see [`task.md`](task.md).

---

## 1. The Question

Most chaos tools inject failure on a schedule and trust the system to survive. This framework asks
a different question first:

> **"Is the system healthy enough, right now, to tolerate a fault injection?"**

It watches live metrics, computes a **Resilience Risk Score (RRS)**, classifies the system as
**SAFE / MODERATE / CRITICAL / UNKNOWN**, and deletes a service pod **only inside a safe window**.
Kubernetes then self-heals. When observability itself is degraded, it refuses to inject — the gate
**fails closed**.

The contribution is the **explainable decision layer in front of chaos**, not chaos itself.

---

## 2. The Control Loop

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

## 3. The Risk Model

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
thresholds. The `[0, 100]` bound only holds when the weights sum to one — that is what makes the
validation necessary rather than cosmetic.

Implementation: [`risk-engine/risk-core.js`](../risk-engine/risk-core.js) — pure, dependency-free,
no I/O, which is what makes it unit-testable.

### 3.1 Decision Policy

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

Boundaries are exclusive: an RRS of exactly 40 is `MODERATE`.

Three states collapse into two decisions. MODERATE and CRITICAL both mean "do not start";
MODERATE survives as a distinct label for observability. There is no running experiment with an
adjustable intensity yet, so the only lever is start / do-not-start.

A SAFE verdict is necessary but not sufficient: the cooldown must have expired too, so the platform
has at least 90 s to self-heal and the metrics have time to settle between experiments.

Every cycle is logged with its full inputs — raw metrics, normalized metrics, RRS, state, decision,
and the resulting action (`DELETED_POD:...`, `SKIPPED_COOLDOWN`, `BLOCKED_OBSERVABILITY_LOSS`). Any
decision can be recomputed by hand from its own record. That is a deliberate choice of rule-based
scoring over learned scoring: the gate must be auditable.

### 3.2 Calibration Characteristics

Measured against this testbed's own metrics, so the model's behaviour is on the record rather than
implied. Using the real `risk-core.js`:

```
  baseline (latency 325ms, 5% errors, CPU 0.75%, mem 21%)

    latency     32.50  x0.35  =  11.38     <- 66% of the score
    errorRate   10.00  x0.35  =   3.50
    cpu          0.75  x0.20  =   0.15
    memory      21.00  x0.10  =   2.10
                           RRS =  17.13  -> SAFE

  RRS range from latency alone (20k draws):  7.5 - 32.0   (headroom to 40: 8.0)

  MODERATE boundary, latency held at 325ms:
    error rate 30%  ->  RRS 34.6  SAFE
    error rate 40%  ->  RRS 41.6  MODERATE
```

Three properties worth knowing before tuning:

1. **Latency dominates.** It contributes 3.25x what error rate does despite the weights declaring
   them equal, because weights apply *after* normalization — the saturation points set real
   influence, not the weights.
2. **CPU is close to inert here.** This workload does not burn CPU (0.9% of the score).
3. **The MODERATE boundary sits near 40% error rate** in this configuration.

These are properties of the current calibration, which is tuned against the demonstration's two
operating points (`FAILURE_RATE` 0.05 and 0.5). An SLO-relative normalization is scoped in
[`task.md`](task.md).

---

## 4. Components

| Component | Port | Role |
|---|---|---|
| `service-a` | 3000 | Subject under test. Simulated latency (50-749 ms) and configurable failure rate (`FAILURE_RATE`, default 0.05) |
| `service-b` | 3001 | Background worker. Publishes the same `app_cpu_usage_percent` / `app_memory_usage_percent` names as service-a, distinguished by the `service` label |
| `risk-engine` | 3002 | The decision layer. Queries Prometheus, scores, decides, deletes |
| `loadgen` | 3005 | In-cluster client. 4 workers, ~5.6 req/s, records HTTP status and duration of every request |
| Prometheus | 9090 | Scrapes every pod of both services plus the gate |
| Grafana | 3000 | Provisioned dashboard, "Adaptive Chaos - Risk Gate" |
| `chaos-module` | — | Standalone CLI for one manual injection, outside the gate |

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
  │   ├── showcase.sh             cold-start + live views + demo + teardown
  │   ├── watch-stats.sh          live client-visible outcome view
  │   ├── kill.sh                 escalating teardown tiers (dry-run by default)
  │   ├── run-campaign.sh         the evaluation harness
  │   ├── analyze-campaign.py     campaign results -> summary.json
  │   ├── make-figures.py         regenerates the paper's figures
  │   ├── make-architecture.py    regenerates the architecture diagram
  │   └── run-all.ps1             Windows one-click launcher
  ├── doc/                        this file and task.md
  ├── paper.tex                   the paper source
  └── RUN-EMERGENCY.cmd           Windows double-click entry point
```

### 4.1 Capabilities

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

Forward-looking capabilities are tracked in [`task.md`](task.md).

---

## 5. Running It

### 5.1 Prerequisites

| Tool | Minimum | Used for |
|------|---------|----------|
| Docker | latest stable | Container runtime and image builds |
| Node.js | 20 LTS | Running the services locally (optional) |
| kubectl | latest stable | Talking to the cluster |
| Minikube | latest stable | Local single-node Kubernetes |

### 5.2 Start, build, deploy

```bash
minikube start --driver=docker
eval "$(minikube -p minikube docker-env --shell bash)"     # fish: minikube -p minikube docker-env --shell fish | source

# Four images. imagePullPolicy: Never means they MUST be built inside Minikube's
# Docker daemon -- that is what the docker-env line above arranges.
docker build -t adaptive-chaos-service-a:local   ./service-a
docker build -t adaptive-chaos-service-b:local   ./service-b
docker build -t adaptive-chaos-risk-engine:local ./risk-engine
docker build -t adaptive-chaos-loadgen:local     ./loadgen

kubectl apply -f ./k8s/prometheus.yaml -f ./k8s/grafana.yaml \
              -f ./k8s/services.yaml   -f ./k8s/deployments.yaml \
              -f ./k8s/loadgen.yaml

for d in service-a service-b risk-engine prometheus grafana; do
  kubectl rollout status deployment/$d --timeout=180s
done
```

### 5.3 Start the traffic

**Required.** The gate reads Prometheus, and Prometheus only has data when traffic flows.

```bash
kubectl scale deployment/loadgen --replicas=1
kubectl rollout status deployment/loadgen --timeout=120s
```

With no traffic every cycle correctly reports `UNKNOWN` / `BLOCK_CHAOS` — that is the fail-closed
behaviour working, not a fault.

### 5.4 Verify

```bash
kubectl get pods        # service-a 2/2; everything else 1/1
kubectl exec deploy/risk-engine -- wget -qO- http://localhost:3002/decision
```

A healthy system reports `systemState: "SAFE"`, `decision: "ALLOW_CHAOS"`. `chaosAction` reads
`DELETED_POD:<name>` on a cycle that injected, or `SKIPPED_COOLDOWN` on one held back.

### 5.5 Port forwards

| Component | Command | URL |
|-----------|---------|-----|
| Risk Engine | `kubectl port-forward svc/risk-engine 3002:3002` | http://localhost:3002/decision |
| Grafana | `kubectl port-forward svc/grafana 3003:3000` | http://localhost:3003 |
| Prometheus | `kubectl port-forward svc/prometheus 9090:9090` | http://localhost:9090 |
| Service A | `kubectl port-forward svc/service-a 3000:3000` | http://localhost:3000/api |
| Client stats | `kubectl port-forward svc/loadgen 3005:3005` | http://localhost:3005/stats |

Grafana is forwarded on 3003 to avoid colliding with Service A on 3000. Login is `admin` / `admin`
(demo only — see Security Notes).

```bash
curl -sS http://localhost:3002/decision      # the verdict, as JSON
curl -sS http://localhost:3002/metrics       # gate self-metrics
kubectl logs deployment/risk-engine -f       # the decision stream, live
```

### 5.6 Tests

```bash
cd risk-engine && npm test        # 13 tests, Node's built-in runner, no install step
```

---

## 6. The Three Demonstrated Behaviours

`scripts/demo.sh` walks them end to end, ~6 minutes, and restores the cluster on exit. It is
deliberately not the measurement harness — `run-campaign.sh` measures, this one demonstrates.

```
  ┌─────────────────────────────────────────────────────────────────────────┐
  │  PHASE 1   HEALTHY        FAILURE_RATE=0.05                             │
  │            -> state SAFE, RRS well under 40, a pod deleted,             │
  │               Kubernetes replacing it in ~1-2 s                         │
  ├─────────────────────────────────────────────────────────────────────────┤
  │  PHASE 2   DEGRADED       FAILURE_RATE=0.5                              │
  │            -> RRS crosses 40 into MODERATE, every cycle blocked,        │
  │               NO pods deleted                                           │
  ├─────────────────────────────────────────────────────────────────────────┤
  │  PHASE 3   OBS. LOSS      Prometheus scaled to zero                     │
  │            -> state UNKNOWN, action BLOCKED_OBSERVABILITY_LOSS,         │
  │               still no chaos -- the gate fails closed                   │
  └─────────────────────────────────────────────────────────────────────────┘
```

One command that does the whole thing including cold start and teardown:

```bash
bash scripts/showcase.sh
```

The **Grafana dashboard** ("Adaptive Chaos - Risk Gate") is provisioned automatically: current
state and RRS, the RRS trace against the 40/70 thresholds, chaos outcomes per cycle, pods ready,
and per-pod CPU and memory.

---

## 7. Scripts

| Script | For |
|---|---|
| `scripts/showcase.sh` | One command: cold-start, open live views, run the demo, tear down |
| `scripts/demo.sh` | Three narrated phases, restores the cluster on exit |
| `scripts/watch-stats.sh` | Live client-side view — "did the user notice" |
| `scripts/kill.sh` | Teardown in escalating tiers; dry-run by default |
| `scripts/run-campaign.sh` | The evaluation harness, four arms |
| `scripts/analyze-campaign.py` | Campaign results → `results/summary.json` |
| `scripts/make-figures.py` | Regenerates the paper's figures |
| `scripts/make-architecture.py` | Regenerates the architecture diagram |
| `scripts/run-all.ps1` | Windows one-click launcher — see note below |
| `chaos-module/chaos-injector.js` | One manual pod deletion, outside the gate |

**Note on `run-all.ps1`.** It builds three images (it omits `adaptive-chaos-loadgen:local`) and
applies four manifests (it omits `k8s/loadgen.yaml`). A cluster launched that way has no traffic
source, so the gate reports `UNKNOWN` / `BLOCK_CHAOS` until the load generator is started by hand:

```bash
kubectl scale deployment/loadgen --replicas=1
```

---

## 8. Reproducing the Evaluation

```bash
bash scripts/run-campaign.sh                 # all four arms, ~55 min
bash scripts/run-campaign.sh baseline        # or one arm at a time
python3 scripts/analyze-campaign.py          # summary -> results/summary.json
python3 scripts/make-figures.py              # regenerates the paper's figures
```

Each arm restarts the risk engine so a run's log holds exactly that run's cycles, and resets the
load generator's counters so client-visible outcomes are scoped to the same window. Raw captures
land in `results/`, which is generated and therefore not version controlled.

### 8.1 Measured Behaviour

Four arms, three repeats of eight control cycles each, driven by the in-cluster load generator.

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

- **Baseline** — the gate admits chaos, deletes three pods per run, and Kubernetes replaces each
  within 1-2 s. Even here injections cost ~4.3 client-visible transport errors: chaos is never
  free, which is why the decision to spend it should be deliberate.
- **Degraded** — the same pods survive every cycle and RRS sits above 40. The gate spends nothing
  while the system is in trouble.
- **Degraded, ungated** — a schedule-driven arm injecting at the same 90 s cadence pays that cost
  under the worst possible conditions: 3.7 transport errors per run against zero for the gated arm,
  and buys no additional signal.
- **Observability loss** — the services stay healthy (5.8% client failure rate) yet every cycle
  records UNKNOWN and blocks. The gate declines to assume health it cannot observe.

### 8.2 How It Compares

| Dimension | Schedule-based tools | Guardrailed platforms | This framework |
|-----------|---------------------|----------------------|----------------|
| Trigger | Random / schedule | Policy or SLO | Live RRS gate |
| Risk assessment | None — assumes constant resilience | Yes, requires SLO infrastructure | Yes, from metrics already present |
| Explainability | Low | Platform-internal | Every decision recomputed from its logged inputs |
| Footprint | Small | Operator, CRDs, agents | One small controller |
| Fits | Production with deep redundancy | Organisations with SRE tooling | Pre-production, educational, research |

---

## 9. Operational Behaviour

Two properties of the running system that are worth knowing when reading logs.

**Startup.** Prometheus and the risk engine are scaled up together, but the risk engine binds its
port in about a second while Prometheus needs several. The gate therefore waits for Prometheus's
`/-/ready` before its first cycle (`waitForPrometheus()`), bounded at 60 s and non-fatal — if the
readiness endpoint does not answer, the loop starts anyway and the cycles fail closed on their own.
`/health` and `/decision` serve throughout, since the wait is asynchronous.

**Query tolerance.** Each Prometheus query is attempted up to three times, 500 ms apart. The four
queries run in parallel, so the worst case is ~16 s per cycle against a 30 s interval. A single slow
query no longer turns a whole cycle into `BLOCKED_OBSERVABILITY_LOSS`.

Prometheus carries a `readinessProbe` on `/-/ready` and resource requests (100 m / 256 Mi), which
lifts the pod out of BestEffort QoS. No memory *limit* is set deliberately: a limit would allow the
kernel to OOM-kill Prometheus as the TSDB grows.

---

## 10. Security Notes

- Grafana ships with hardcoded `admin` / `admin` in `k8s/grafana.yaml`. **Demo only** — never deploy
  to a shared or production cluster without replacing the credentials.
- The Risk Engine's API has no authentication. It is intended for a local, single-user cluster.
- The controller runs under a dedicated ServiceAccount bound to a namespaced Role granting only
  `get`, `list`, `watch` and `delete` on pods. It can terminate pods and touch nothing else.
- The gate's `/metrics` endpoint is hand-rolled rather than delegated to a metrics library: this is
  the one process holding pod-delete permission, so each dependency it does not take is one that
  cannot be turned against the cluster.
- The chaos target selector is an argument array passed to `execFileSync`, not a shell string, so a
  selector or pod name can never be interpreted as shell syntax.

---

## 11. Troubleshooting

| Symptom | Check |
|---------|-------|
| `minikube` / `docker` not recognised | Reopen the shell so the PATH updates; verify with `--version` |
| Pods stuck in `ImagePullBackOff` | Images must be built inside Minikube's daemon — re-run the `minikube docker-env` line |
| Prometheus shows no data | Confirm targets are up in the Prometheus UI; check the services are `Running` |
| Risk Engine cannot delete a pod | Verify the RBAC in `deployments.yaml` is applied and `risk-engine-sa` is attached |
| Decisions always BLOCK, state UNKNOWN | No traffic means no metrics. Start the load generator: `kubectl scale deployment/loadgen --replicas=1` |
| RRS reads NaN on the dashboard | Same cause as above — an idle system is unobservable, and the gate correctly fails closed |
| Cluster unreachable after a laptop sleep | `minikube start` again; pods resume, no redeploy needed |
| Started via `RUN-EMERGENCY.cmd` and the gate never leaves UNKNOWN | That launcher does not start the load generator — see the note in Scripts |

---

## License

MIT.
