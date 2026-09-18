# Forward Work

**What this project would do next.** The current state is in
[`description.md`](description.md).

**How this file is maintained:** when an item is completed it is removed from here and the resulting
behaviour is written into `description.md`. This file holds only work that is not yet built, so
nothing appears in both.

Priority tags come from the original impact tracker: **P0** highest, then **P1**, **P2**.
Phase numbers refer to the phased plan the framework was scoped around.

---

## 0. Near-Term

Small, self-contained items with an obvious finish line.

**Align `scripts/run-all.ps1` with the documented run path**
It builds three images (omits `adaptive-chaos-loadgen:local`) and applies four manifests (omits
`k8s/loadgen.yaml`), so a cluster launched through `RUN-EMERGENCY.cmd` has no traffic source and the
gate reports `UNKNOWN` / `BLOCK_CHAOS` until the load generator is started by hand. Either add the
missing build and apply steps, or have the launcher start the load generator as part of its flow.

**Move the RRS normalization onto SLO-relative saturation points**
Latency and error rate currently saturate at round numbers (1000 ms, 50%). Deriving the saturation
point from a stated objective — "p99 under 300 ms", "error rate under 1%" — makes risk a distance
from a promise that can be defended, and removes the need to re-tune constants whenever the
demonstration's operating points change.

**Expose a readiness probe on the risk engine**
The deployment has none, so `kubectl rollout status deployment/risk-engine` returns as soon as the
container starts, while the gate may still be inside its Prometheus readiness wait.

**Bound the experiment's Prometheus retention**
`k8s/prometheus.yaml` runs with the default 15-day retention and no `--storage.tsdb.retention.time`,
so the TSDB grows without limit on a long-lived cluster.

---

## 1. Fault Injection & Experiment Primitives

**Define the L1–L10 fault taxonomy as data, with one injector per level**
Encode the ten fault classes as declarative experiment definitions rather than code paths, so the
selector can iterate over the taxonomy. Pod deletion is the base primitive today; the remaining
levels ladder onto it.

**Land injector primitives for CPU/memory stress, netem latency-loss, dependency outage, and app-level failure toggles**
Each backend must be startable *and* stoppable mid-flight — that is what makes REDUCE/ABORT and
boundary abort physically possible. Service A's latency and failure behaviour exists today as a
random baseline rather than as an on-demand switch.

**Build an injector registry replacing the single `kubectl delete pod` code path**
One registry of backends, selected by experiment type, so adding a fault class is a registration
rather than a new branch. Kubernetes-native mechanisms are the natural substrate.

**Introduce the experiment object E = (F, S, M, D, T, C, L)**
Fault type, scope, magnitude, duration, timing, combination, load — the seven-dimensional unit the
search layer selects over. The control loop today has no experiment notion at all.

**Make Service B a genuine dependency of Service A** *(P0)*
A real dependency edge is the raw material for cascade and interaction discovery. Without it there
is nothing for degradation to propagate along, so the interaction analysis has no substrate.

**Bring workload intensity (`L`) under experiment control**
The load generator reads `WORKERS` / `TARGET_RPS` from the environment at startup with no runtime
rate control, so load pressure cannot currently be a varied experiment dimension. A controllable
traffic arm unlocks the capacity-pressure fault class.

---

## 2. Decision Policy, Selection & Escalation

**Split the control loop into an Entropy Search layer and an independent Safety Controller**
Selection proposes, safety disposes, and safety can veto irrespective of what selection wants.
`risk-engine/index.js` today is a single loop that scores, decides, and injects in one pass.

**Build the escalation controller across magnitude, blast radius, duration, timing, and composition**
Progress CPU 20→40→80%, latency 50→100→400 ms, 1 pod→25→100%, 5 s→60 s, and
single→pair→triple→sequential→cascade — with each next step guided by prior outcomes rather than a
fixed severity table. This is the mechanism that turns the fault taxonomy into an adaptive search
rather than a script.

**Move decision thresholds from fixed constants to rolling-baseline adaptive thresholds** *(P1)*
Replace the static 40/70 SAFE/MODERATE/CRITICAL constants with anomaly-based baselining against a
healthy reference window, so the gate adapts to the system's own normal instead of a tuned number.

**Give the safety controller real ALLOW / REDUCE / ABORT semantics with an independent veto**
`decisionFromState` returns an honest ALLOW/BLOCK today, but the only real lever is
start-or-don't-start. Genuine REDUCE (tune a running fault) and ABORT (kill it mid-flight) arrive
with trajectory control.

**Expand safety-controller inputs beyond the four metrics**
Add error-budget consumption, declared SLO definitions, operational invariants, recovery state,
current fault load, and predicted degradation trajectory. The controller reads latency, error rate,
CPU, and memory only.

**Capture a healthy baseline before each experiment**
Sample p99, error rate, availability, and throughput pre-injection and store them alongside the
experiment, so degradation is measured as deviation from that run's own baseline rather than from an
absolute.

**Add an in-engine experiment and decision history store, with replay** *(P1)*
Record every experiment, decision, trajectory, and outcome so next-selection and the resilience
profile have evidence, and so a restart does not erase history. The campaign harness persists
per-run logs externally; the engine itself keeps only `lastDecision` in memory.

**Extend the cooldown gate into a full experiment budget and scheduling policy**
The 90 s cooldown is the only pacing mechanism today. A learned policy would budget experiments
against remaining safety margin and cost rather than a fixed interval.

---

## 3. Trajectory Observation & Boundary Control

**Sample the response trajectory x(t) during each experiment**
Query Prometheus on a short cadence while a fault is running, and store the series per experiment.
This is the conceptual core of the framework: it distinguishes healthy→degrade→stabilize from
healthy→degrade→collapse, which a 30 s periodic check cannot see.

**Detect the boundary and abort or reduce the running experiment mid-flight**
Terminate or dial back an in-flight fault when p99 or error trends approach a configured unsafe
line, rather than only gating the *next* cycle. This is what implements "approach the boundary
without crossing the verified unsafe region".

**Characterize recovery behaviour quantitatively**
Measure recovery time, recovery success, and self-heal latency as first-class outputs. Raw pod
layouts are captured per run today, but recovery is not yet a computed metric.

**Model the system response as a state trajectory with distinguishable phases**
Classify each sample as healthy / degradation / stabilization / accelerating degradation / collapse,
so boundary proximity is detectable from the slope rather than a single threshold crossing.

---

## 4. Analysis, Resilience Model & Profile

**Build the interaction and temporal analysis layer**
Classify outcomes as independent / additive / nonlinear / temporal / cascading, and compare `A→B`
against `B→A` against `A→wait(Δt)→B`. Fault combinations are not commutative, and this is a
first-class concern of the thesis.

**Add the failure-phenotype classifier**
Derive Elastic / Brittle / Delayed-collapse / Cascading / antifragile from the empirical trajectory.
These are outputs of experimentation rather than assumptions, and they are what make the profile
describe *how* the system fails rather than only how much it can take.

**Emit a Resilience Profile as the primary output, exposed alongside `/decision`**
Per-level PASS / WARNING / BOUNDARY / NOT-ENTERED, verified envelope limits (max pods lost, max
latency, max packet loss, max traffic multiple), dominant phenotype, primary interaction,
propagation path, safety-policy verdict, and confidence. A `/profile` endpoint next to `/decision`
is the natural surface.

**Reconstruct propagation and cascade paths from the dependency graph**
Turn observed degradation into the `dependency → retry layer → connection pool → API → queue`
style path the profile is meant to report. Depends on the Service B dependency edge plus topology
awareness.

**Maintain a continuously updated resilience model and detect boundary drift**
Persist topology, fault history, envelope, phenotypes, interactions, recovery, and safety policy as
one model, and re-evaluate the boundary after each deployment to answer "has the resilience boundary
changed?".

---

## 5. Observability & Telemetry Ingestion

**Ingest Kubernetes API state and discover service topology / dependency relationships**
Move from four PromQL scalars to a topology view the selector can reason over — which services
exist, which depend on which, which pods back a service.

**Add OpenTelemetry traces and logs alongside metrics**
Trace and log signals are what make retry amplification and queue buildup visible as propagation
rather than as a single latency number.

**Adopt Chaos Mesh (or equivalent) as a structured fault-injection substrate**
A CRD-based injector provides start/stop control and scheduling natively rather than through
hand-rolled backends.

**Extend the provisioned Grafana dashboard to the new signals**
Add panels for the experiment trajectory x(t), envelope / boundary proximity, escalation step, and
the resilience profile, so the dashboard tells the boundary-discovery story and not only the gate
story. The existing dashboard extends cleanly.

---

## 6. Evaluation & Tooling

**Extend the campaign harness to the boundary-discovery and safety metrics**
Compute experiments-to-boundary, boundary estimation error, safe-region and unexplored-region
coverage, redundant-experiment rate, false-abort rate, safety-policy violations, and experiments
terminated before unsafe conditions. The four-arm harness measures gate behaviour; these measure the
research claim.

**Add fault-discovery metrics: single-fault, multi-fault, interaction, and cascade discoveries**
The central hypothesis concerns *richer* boundary evidence, which needs counters for what was
discovered rather than only how the gate behaved.

**Implement Baseline B (progressive/manual chaos) and Baseline C (adaptive scenario generation)**
The comparison calls for at least three categories; the current ungated arm is a schedule-driven
static baseline. Baseline B is manual escalation by a predefined policy; Baseline C is
telemetry-driven scenario generation short of the full envelope methodology.

**Measure efficiency and reproducibility metrics**
CPU/memory overhead, experiment duration, telemetry volume, and control-plane latency, plus
repeated-reproduction rate, confidence intervals, and boundary stability across runs.

**Add an integration test against a mocked Prometheus** *(P0)*
Unit coverage of the scoring and decision math is in place. The end-to-end cycle — query →
normalize → score → decide → act — is still verified only against a live cluster.

**Stand up a CI pipeline gating on tests and `npm audit`** *(P2)*
An automated build/test/audit gate is the credibility item behind every measured result.

**Version-control the measurement artifacts**
`results/` is generated and gitignored, so campaign outputs and `summary.json` are not reproducible
from a clean checkout.

---

## 7. Engineering Hygiene & Architecture

**Replace the `kubectl` shell-out with `@kubernetes/client-node`** *(P1)*
Shelling out is bounded and injection-safe today, but a client library gives typed, auditable
start/stop control and removes the external binary dependency. It is a prerequisite for real
injector start/stop.

**Take the blocking `kubectl` call off the event loop**
`execFileSync` blocks Node for up to `KUBECTL_TIMEOUT_MS` (10 s), during which `/health` and
`/decision` are unresponsive. An async client or `execFile` returns the endpoint availability.

**Scope RBAC to the target pods rather than the whole namespace** *(P2)*
The current Role grants get/list/watch/delete on all pods in the namespace, tightening the posture
of the one component holding pod-delete permission.

**Fold the standalone `chaos-module` CLI into the injector registry**
`chaos-module/chaos-injector.js` duplicates the engine's pod-delete path; once a registry exists it
becomes one backend behind one interface rather than a second copy.

**Publish the layered architecture and settle the project identity**
Document the search / safety / injector separation as the architecture once the layers land, and
reconcile the naming — the paper uses *Entropy Chaos* while the README reads "Adaptive Risk-Aware
Chaos Engineering".

---

## 8. Operations & Security

**Load Grafana credentials from a Secret and authenticate the Risk Engine API** *(P0)*
`k8s/grafana.yaml` hardcodes `admin`/`admin`, and `/decision`, `/metrics`, and `/health` are
unauthenticated. Both are documented as demo-only today; a shared deployment needs Secret-backed
credentials and an auth boundary.

---

## 9. Intelligence Layer

**Add ML-based search improvement behind the deterministic engine**
Bayesian optimization, contextual bandits, causal inference, graph learning, anomaly forecasting,
reinforcement learning, learned failure models, and predictive boundary estimation are the named
extensions. The deterministic, interpretable engine remains meaningful on its own, so these layer on
top rather than replace it.
