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

Most chaos tools inject failure on a schedule and trust the system to survive. This framework asks
a different question first:

> **"Is the system healthy enough, right now, to tolerate a fault injection?"**

It watches live metrics, computes a **Resilience Risk Score (RRS)**, classifies the system as
**SAFE / MODERATE / CRITICAL / UNKNOWN**, and deletes a service pod **only inside a safe window**.
Kubernetes then self-heals. When observability itself is degraded, it refuses to inject — the gate
**fails closed**.

The contribution is the **explainable decision layer in front of chaos**, not chaos itself.

---

## Documentation

| Document | Contents |
|----------|----------|
| **[doc/description.md](doc/description.md)** | **Current state** — the control loop, the risk model and its calibration, components, how to run it, scripts, measured results, security notes, troubleshooting |
| **[doc/task.md](doc/task.md)** | **Forward work** — what the project would do next |
| [paper.tex](paper.tex) | The paper source |

When work completes it moves out of `task.md` and into `description.md`.

---

## Quick Start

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

kubectl scale deployment/loadgen --replicas=1     # traffic is required
```

Then read the gate's verdict:

```bash
kubectl exec deploy/risk-engine -- wget -qO- http://localhost:3002/decision
```

A healthy system reports `systemState: "SAFE"`, `decision: "ALLOW_CHAOS"`. Full instructions,
including the Windows path, are in [doc/description.md](doc/description.md).

To watch it work: `bash scripts/showcase.sh`.

---

## License

MIT.
