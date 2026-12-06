# Security Policy

## Supported Versions

| Version | Supported          |
| ------- | ------------------ |
| main    | :white_check_mark: |

## Reporting a Vulnerability

If you discover a security vulnerability, please report it responsibly:

1. **Do not** create a public GitHub issue.
2. Email the maintainers directly at: security@entropy-chaos.example.com
3. Include:
   - Description of the vulnerability
   - Steps to reproduce
   - Potential impact
   - Suggested fix (if any)

We will acknowledge receipt within 48 hours and provide a timeline for a fix.

## Security Model

### Threat Model

Entropy Chaos operates in a **single-tenant, trusted-environment** model. It is designed for:

- Local development clusters (Minikube, kind)
- CI/CD pipelines with isolated namespaces
- Pre-production testing environments

**It is NOT designed for:**
- Multi-tenant production clusters
- Environments with untrusted workloads
- Clusters without network policies

### Trust Boundaries

```
┌─────────────────────────────────────────────────────────────┐
│                    Kubernetes Cluster                       │
│  ┌──────────────┐  ┌──────────────┐  ┌──────────────────┐  │
│  │  Risk Engine │  │  Service A   │  │   Service B      │  │
│  │  (pod delete)│◄─┤  (client)    │  │   (dependency)   │  │
│  └──────┬───────┘  └──────┬───────┘  └────────┬─────────┘  │
│         │                 │                   │            │
│         ▼                 ▼                   ▼            │
│  ┌──────────────────────────────────────────────────┐     │
│  │           Prometheus (metrics)                   │     │
│  └──────────────────────────────────────────────────┘     │
│                           │                                │
│                           ▼                                │
│  ┌──────────────────────────────────────────────────┐     │
│  │           Grafana (visualization)                │     │
│  └──────────────────────────────────────────────────┘     │
└─────────────────────────────────────────────────────────────┘
```

### Permissions

The Risk Engine runs with a dedicated ServiceAccount granted **only**:
- `get`, `list`, `watch`, `delete` on `pods` in the target namespace
- No access to secrets, configmaps, or other resources

### Network Exposure

| Component | Port | Exposure | Auth |
|-----------|------|----------|------|
| Service A | 3000 | ClusterIP | None |
| Service B | 3001 | ClusterIP | None |
| Risk Engine | 3002 | ClusterIP | None |
| LoadGen | 3005 | ClusterIP | None |
| Prometheus | 9090 | ClusterIP | None |
| Grafana | 3000 | ClusterIP | Basic (Secret) |

**No component exposes a public LoadBalancer or Ingress by default.**

### Authentication & Authorization

- **Risk Engine API** (`/decision`, `/metrics`, `/health`, `/safety`, `/experiments`): No authentication in current version. Intended for cluster-internal access only.
- **Grafana**: Credentials stored in Kubernetes Secret (`grafana-credentials`). Default password must be changed before any shared deployment.
- **Prometheus**: No authentication. Scrapes internal endpoints only.
- **Kubernetes API**: Risk Engine uses its ServiceAccount token for pod eviction.

### Secrets Management

| Secret | Purpose | Rotation |
|--------|---------|----------|
| `grafana-credentials` | Grafana admin login | Manual (update Secret) |
| ServiceAccount token | Risk Engine K8s API | Automatic (Kubernetes) |

### Known Limitations

1. **No mTLS between components** - All intra-cluster traffic is unencrypted.
2. **No API authentication** - Risk Engine endpoints are open within the cluster network.
3. **Namespace-scoped RBAC only** - The Risk Engine can delete any pod in its namespace matching the selector. Label-based restriction not enforced by RBAC.
4. **No audit logging** - Experiment actions logged to stdout only.

### Hardening for Production Use

If deploying beyond a development environment:

1. **Enable mTLS** (e.g., Istio, Linkerd, or cert-manager)
2. **Add API authentication** (OAuth2 Proxy, API keys, or mutual TLS)
3. **Restrict RBAC further** - Use admission controllers (Kyverno, OPA) to limit pod deletion to specific labels
4. **Enable audit logging** - Configure Kubernetes audit policy for pod deletion events
5. **Network policies** - Restrict traffic to only required ports
6. **Rotate Grafana credentials** - Generate strong password, store in sealed secret
7. **Monitor for anomalies** - Alert on unexpected pod deletions or RRS spikes

### Security Testing

Run security checks locally:

```bash
# Dependency audit
cd risk-engine && npm audit
cd ../service-a && npm audit
cd ../service-b && npm audit
cd ../loadgen && npm audit

# Kubernetes manifest validation
kubeconform -strict ./k8s/*.yaml

# Container security scan (requires trivy)
trivy image adaptive-chaos-risk-engine:local
```

## Disclosure Timeline

- Day 0: Vulnerability reported
- Day 1-2: Acknowledgment and initial assessment
- Day 7: Preliminary fix or mitigation available
- Day 30: Fix released (or extended timeline communicated)
- Day 90: Public disclosure (coordinated with reporter)

## Contact

For security concerns, email: security@entropy-chaos.example.com

PGP Key: [Available on request]