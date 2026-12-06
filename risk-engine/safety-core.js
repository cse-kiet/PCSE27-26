// safety-core.js
// Independent Safety Controller — pure, dependency-free, no I/O.
// Evaluates hard safety invariants that veto chaos authorization regardless of RRS.
// This is the "fail closed" layer: if safety cannot be established, chaos is blocked.

const DEFAULT_SAFETY_LIMITS = {
    // Individual metric absolute limits (raw units, not normalized)
    // Exceeding ANY of these blocks chaos, even if RRS < 40.
    maxErrorRatePercent: 10,      // 10% error rate = hard block
    maxLatencyMs: 2000,           // 2s latency = hard block
    maxCpuPercent: 90,            // 90% CPU = hard block
    maxMemoryPercent: 90,         // 90% memory = hard block

    // Observability requirements
    maxMetricAgeMs: 30000,        // Metrics older than 30s = stale
    minReplicasReady: 2,          // Minimum healthy replicas required
    maxConcurrentExperiments: 1,  // Only one experiment at a time
    experimentBudgetPerHour: 10,  // Max experiments per hour

    // Cooldown (also in risk-core, but safety controller owns the authoritative state)
    cooldownMs: 90000,
};

// Reason codes for machine-readable blocked decisions
const BLOCK_REASONS = {
    // Metric validity
    ERROR_RATE_EXCEEDED: 'ERROR_RATE_EXCEEDED',
    LATENCY_EXCEEDED: 'LATENCY_EXCEEDED',
    CPU_EXCEEDED: 'CPU_EXCEEDED',
    MEMORY_EXCEEDED: 'MEMORY_EXCEEDED',

    // Observability
    METRICS_STALE: 'METRICS_STALE',
    METRICS_INCOMPLETE: 'METRICS_INCOMPLETE',
    METRICS_INVALID: 'METRICS_INVALID',        // NaN, negative, infinity
    ZERO_TRAFFIC: 'ZERO_TRAFFIC',              // No requests in window
    PROMETHEUS_UNAVAILABLE: 'PROMETHEUS_UNAVAILABLE',
    PARTIAL_SCRAPE_FAILURE: 'PARTIAL_SCRAPE_FAILURE',

    // Capacity
    INSUFFICIENT_REPLICAS: 'INSUFFICIENT_REPLICAS',
    REPLICAS_NOT_READY: 'REPLICAS_NOT_READY',

    // Experiment control
    EXPERIMENT_IN_PROGRESS: 'EXPERIMENT_IN_PROGRESS',
    EXPERIMENT_BUDGET_EXHAUSTED: 'EXPERIMENT_BUDGET_EXHAUSTED',
    COOLDOWN_ACTIVE: 'COOLDOWN_ACTIVE',
    TARGET_NOT_AUTHORIZED: 'TARGET_NOT_AUTHORIZED',
    NAMESPACE_NOT_AUTHORIZED: 'NAMESPACE_NOT_AUTHORIZED',
    WORKLOAD_TYPE_NOT_ALLOWED: 'WORKLOAD_TYPE_NOT_ALLOWED',
    PDB_LIMIT: 'PDB_LIMIT',

    // Recovery
    PREVIOUS_EXPERIMENT_NOT_RECOVERED: 'PREVIOUS_EXPERIMENT_NOT_RECOVERED',

    // Configuration
    INVALID_CONFIGURATION: 'INVALID_CONFIGURATION',
    DEMO_MODE_LIVE_BLOCKED: 'DEMO_MODE_LIVE_BLOCKED',
};

function loadSafetyLimits(env) {
    const e = env || {};
    const limits = { ...DEFAULT_SAFETY_LIMITS };

    // Allow overrides via environment (SAFETY_MAX_ERROR_RATE, etc.)
    // Map camelCase keys to SCREAMING_SNAKE_CASE env vars
    const envMap = {
        maxErrorRatePercent: 'SAFETY_MAX_ERROR_RATE_PERCENT',
        maxLatencyMs: 'SAFETY_MAX_LATENCY_MS',
        maxCpuPercent: 'SAFETY_MAX_CPU_PERCENT',
        maxMemoryPercent: 'SAFETY_MAX_MEMORY_PERCENT',
        maxMetricAgeMs: 'SAFETY_MAX_METRIC_AGE_MS',
        minReplicasReady: 'SAFETY_MIN_REPLICAS_READY',
        maxConcurrentExperiments: 'SAFETY_MAX_CONCURRENT_EXPERIMENTS',
        experimentBudgetPerHour: 'SAFETY_EXPERIMENT_BUDGET_PER_HOUR',
        cooldownMs: 'SAFETY_COOLDOWN_MS',
    };

    for (const [key, envKey] of Object.entries(envMap)) {
        if (e[envKey] !== undefined) {
            const val = Number(e[envKey]);
            if (!Number.isFinite(val) || val < 0) {
                throw new Error(`Invalid safety limit ${envKey}: ${e[envKey]}`);
            }
            limits[key] = val;
        }
    }

    return limits;
}

function validateMetricValue(name, value) {
    if (value === null || value === undefined) {
        return { valid: false, reason: BLOCK_REASONS.METRICS_INCOMPLETE };
    }
    if (!Number.isFinite(value)) {
        return { valid: false, reason: BLOCK_REASONS.METRICS_INVALID };
    }
    if (value < 0) {
        return { valid: false, reason: BLOCK_REASONS.METRICS_INVALID };
    }
    return { valid: true };
}

function checkMetricValidity(rawMetrics) {
    const checks = [
        { name: 'latencyMs', value: rawMetrics.latencyMs },
        { name: 'errorRatePercent', value: rawMetrics.errorRatePercent },
        { name: 'cpuPercent', value: rawMetrics.cpuPercent },
        { name: 'memoryPercent', value: rawMetrics.memoryPercent },
    ];

    for (const { name, value } of checks) {
        const validation = validateMetricValue(name, value);
        if (!validation.valid) {
            return { ok: false, reason: validation.reason, metric: name };
        }
    }
    return { ok: true };
}

function checkMetricFreshness(rawMetrics, metricTimestamps, limits) {
    const now = Date.now();
    const requiredMetrics = ['latencyMs', 'errorRatePercent', 'cpuPercent', 'memoryPercent'];

    for (const metric of requiredMetrics) {
        const ts = metricTimestamps[metric];
        if (!ts || !Number.isFinite(ts)) {
            return { ok: false, reason: BLOCK_REASONS.METRICS_STALE, metric };
        }
        const age = now - ts;
        if (age > limits.maxMetricAgeMs) {
            return { ok: false, reason: BLOCK_REASONS.METRICS_STALE, metric, ageMs: age };
        }
    }
    return { ok: true };
}

function checkZeroTraffic(rawMetrics) {
    // If error rate is 0 but we have no way to know if traffic exists,
    // we need a separate signal. For now, check if latency is reported.
    // A real implementation would check request rate from Prometheus.
    if (rawMetrics.latencyMs === 0 && rawMetrics.errorRatePercent === 0) {
        return { ok: false, reason: BLOCK_REASONS.ZERO_TRAFFIC };
    }
    return { ok: true };
}

function checkIndividualLimits(rawMetrics, limits) {
    const violations = [];

    if (rawMetrics.errorRatePercent > limits.maxErrorRatePercent) {
        violations.push({ reason: BLOCK_REASONS.ERROR_RATE_EXCEEDED, value: rawMetrics.errorRatePercent, limit: limits.maxErrorRatePercent });
    }
    if (rawMetrics.latencyMs > limits.maxLatencyMs) {
        violations.push({ reason: BLOCK_REASONS.LATENCY_EXCEEDED, value: rawMetrics.latencyMs, limit: limits.maxLatencyMs });
    }
    if (rawMetrics.cpuPercent > limits.maxCpuPercent) {
        violations.push({ reason: BLOCK_REASONS.CPU_EXCEEDED, value: rawMetrics.cpuPercent, limit: limits.maxCpuPercent });
    }
    if (rawMetrics.memoryPercent > limits.maxMemoryPercent) {
        violations.push({ reason: BLOCK_REASONS.MEMORY_EXCEEDED, value: rawMetrics.memoryPercent, limit: limits.maxMemoryPercent });
    }

    if (violations.length > 0) {
        return { ok: false, reasons: violations };
    }
    return { ok: true };
}

function checkReplicaHealth(replicaStatus, limits) {
    // replicaStatus: { ready: number, total: number, pods: [{name, ready, deletionTimestamp}] }
    if (!replicaStatus) {
        return { ok: false, reason: BLOCK_REASONS.INSUFFICIENT_REPLICAS };
    }
    if (replicaStatus.ready < limits.minReplicasReady) {
        return { ok: false, reason: BLOCK_REASONS.INSUFFICIENT_REPLICAS, ready: replicaStatus.ready, required: limits.minReplicasReady };
    }
    // Check for pods already terminating
    const terminating = replicaStatus.pods?.filter(p => p.deletionTimestamp)?.length || 0;
    if (terminating > 0) {
        return { ok: false, reason: BLOCK_REASONS.REPLICAS_NOT_READY, terminating };
    }
    return { ok: true };
}

function checkExperimentBudget(experimentState, limits) {
    // experimentState: { activeCount: number, recentCount: number, lastExperimentEnd: timestamp }
    if (experimentState.activeCount >= limits.maxConcurrentExperiments) {
        return { ok: false, reason: BLOCK_REASONS.EXPERIMENT_IN_PROGRESS, active: experimentState.activeCount };
    }
    // Budget: count experiments in last hour
    const oneHourAgo = Date.now() - 3600000;
    const recentInWindow = experimentState.recentExperiments?.filter(e => e.startTime > oneHourAgo)?.length || 0;
    if (recentInWindow >= limits.experimentBudgetPerHour) {
        return { ok: false, reason: BLOCK_REASONS.EXPERIMENT_BUDGET_EXHAUSTED, count: recentInWindow, limit: limits.experimentBudgetPerHour };
    }
    return { ok: true };
}

function checkCooldown(lastChaosAt, limits) {
    const now = Date.now();
    if (now - lastChaosAt < limits.cooldownMs) {
        return { ok: false, reason: BLOCK_REASONS.COOLDOWN_ACTIVE, remainingMs: limits.cooldownMs - (now - lastChaosAt) };
    }
    return { ok: true };
}

function checkRecovery(previousExperiment) {
    // previousExperiment: { endTime, recoveryConfirmed, targetRestored }
    if (previousExperiment && !previousExperiment.recoveryConfirmed) {
        return { ok: false, reason: BLOCK_REASONS.PREVIOUS_EXPERIMENT_NOT_RECOVERED };
    }
    return { ok: true };
}

function checkTargetAuthorization(targetSelector, allowedSelectors) {
    if (!allowedSelectors || allowedSelectors.length === 0) {
        return { ok: true }; // No restriction configured
    }
    if (!allowedSelectors.includes(targetSelector)) {
        return { ok: false, reason: BLOCK_REASONS.TARGET_NOT_AUTHORIZED, selector: targetSelector };
    }
    return { ok: true };
}

function checkNamespaceAuthorization(namespace, allowedNamespaces) {
    if (!allowedNamespaces || allowedNamespaces.length === 0) {
        return { ok: true };
    }
    if (!allowedNamespaces.includes(namespace)) {
        return { ok: false, reason: BLOCK_REASONS.NAMESPACE_NOT_AUTHORIZED, namespace };
    }
    return { ok: true };
}

function checkWorkloadTypeAllowed(workloadType, allowedTypes) {
    if (!allowedTypes || allowedTypes.length === 0) {
        return { ok: true };
    }
    if (!allowedTypes.includes(workloadType)) {
        return { ok: false, reason: BLOCK_REASONS.WORKLOAD_TYPE_NOT_ALLOWED, type: workloadType };
    }
    return { ok: true };
}

// Main safety evaluation function
// Returns { allowed: boolean, reasons: string[], details: object }
function evaluateSafety(input) {
    // input: {
    //   rawMetrics: { latencyMs, errorRatePercent, cpuPercent, memoryPercent },
    //   metricTimestamps: { latencyMs, errorRatePercent, cpuPercent, memoryPercent },
    //   replicaStatus: { ready, total, pods: [...] },
    //   experimentState: { activeCount, recentExperiments: [{startTime, endTime, recoveryConfirmed}], lastExperimentEnd },
    //   lastChaosAt: timestamp,
    //   targetSelector: string,
    //   namespace: string,
    //   workloadType: string,
    //   previousExperiment: { recoveryConfirmed },
    //   limits: safety limits object,
    //   allowedSelectors: string[],
    //   allowedNamespaces: string[],
    //   allowedWorkloadTypes: string[],
    //   executionMode: 'dry-run' | 'live',
    //   demoMode: boolean,
    // }

    const limits = input.limits || DEFAULT_SAFETY_LIMITS;
    const reasons = [];
    const details = {};

    // 1. Metric validity (null, NaN, negative, infinity)
    const validity = checkMetricValidity(input.rawMetrics);
    if (!validity.ok) {
        reasons.push(validity.reason);
        details.metricValidity = validity;
    }

    // 2. Metric freshness
    const freshness = checkMetricFreshness(input.rawMetrics, input.metricTimestamps || {}, limits);
    if (!freshness.ok) {
        reasons.push(freshness.reason);
        details.metricFreshness = freshness;
    }

    // 3. Zero traffic detection
    const traffic = checkZeroTraffic(input.rawMetrics);
    if (!traffic.ok) {
        reasons.push(traffic.reason);
        details.zeroTraffic = traffic;
    }

    // 4. Individual hard limits (the key P0-01 fix)
    const individual = checkIndividualLimits(input.rawMetrics, limits);
    if (!individual.ok) {
        for (const v of individual.reasons) {
            reasons.push(v.reason);
        }
        details.individualLimits = individual;
    }

    // 5. Replica health
    const replicas = checkReplicaHealth(input.replicaStatus, limits);
    if (!replicas.ok) {
        reasons.push(replicas.reason);
        details.replicaHealth = replicas;
    }

    // 6. Experiment budget and concurrency
    const budget = checkExperimentBudget(input.experimentState || {}, limits);
    if (!budget.ok) {
        reasons.push(budget.reason);
        details.experimentBudget = budget;
    }

    // 7. Cooldown
    const cooldown = checkCooldown(input.lastChaosAt || 0, limits);
    if (!cooldown.ok) {
        reasons.push(cooldown.reason);
        details.cooldown = cooldown;
    }

    // 8. Recovery from previous experiment
    const recovery = checkRecovery(input.previousExperiment);
    if (!recovery.ok) {
        reasons.push(recovery.reason);
        details.recovery = recovery;
    }

    // 9. Target authorization
    const targetAuth = checkTargetAuthorization(input.targetSelector, input.allowedSelectors);
    if (!targetAuth.ok) {
        reasons.push(targetAuth.reason);
        details.targetAuth = targetAuth;
    }

    // 10. Namespace authorization
    const nsAuth = checkNamespaceAuthorization(input.namespace, input.allowedNamespaces);
    if (!nsAuth.ok) {
        reasons.push(nsAuth.reason);
        details.namespaceAuth = nsAuth;
    }

    // 11. Workload type authorization
    const wlAuth = checkWorkloadTypeAllowed(input.workloadType, input.allowedWorkloadTypes);
    if (!wlAuth.ok) {
        reasons.push(wlAuth.reason);
        details.workloadAuth = wlAuth;
    }

    // 12. Demo mode isolation: live execution blocked in demo mode
    if (input.demoMode && input.executionMode === 'live') {
        reasons.push(BLOCK_REASONS.DEMO_MODE_LIVE_BLOCKED);
        details.demoMode = { executionMode: input.executionMode };
    }

    return {
        allowed: reasons.length === 0,
        reasons,
        details,
        evaluatedAt: new Date().toISOString(),
    };
}

module.exports = {
    DEFAULT_SAFETY_LIMITS,
    BLOCK_REASONS,
    loadSafetyLimits,
    validateMetricValue,
    checkMetricValidity,
    checkMetricFreshness,
    checkZeroTraffic,
    checkIndividualLimits,
    checkReplicaHealth,
    checkExperimentBudget,
    checkCooldown,
    checkRecovery,
    checkTargetAuthorization,
    checkNamespaceAuthorization,
    checkWorkloadTypeAllowed,
    evaluateSafety,
};