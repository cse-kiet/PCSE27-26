const express = require('express');
const axios = require('axios');

const {
    loadWeights,
    weightWarning,
    normalizeMetrics,
    calculateRRS,
    classifySystem,
    decisionFromState,
} = require('./risk-core');
const engineMetrics = require('./metrics');
const safety = require('./safety-core');
const k8s = require('./k8s-client');

const app = express();
const port = process.env.PORT || 3002;

const PROMETHEUS_URL = process.env.PROMETHEUS_URL || 'http://prometheus:9090';
const TARGET_SERVICE = process.env.TARGET_SERVICE || 'service-a';
const METRIC_PREFIX = process.env.METRIC_PREFIX || TARGET_SERVICE.replace(/-/g, '_');
const SERVICE_LABEL = process.env.SERVICE_LABEL || TARGET_SERVICE;
const TARGET_LABEL = process.env.CHAOS_TARGET_LABEL || `app=${TARGET_SERVICE}`;
const CHECK_INTERVAL_MS = Number(process.env.CHECK_INTERVAL_MS || 30000);
const QUERY_TIMEOUT_MS = Number(process.env.QUERY_TIMEOUT_MS || 5000);
const QUERY_ATTEMPTS = Number(process.env.QUERY_ATTEMPTS || 3);
const QUERY_RETRY_DELAY_MS = Number(process.env.QUERY_RETRY_DELAY_MS || 500);
const STARTUP_WAIT_MS = Number(process.env.STARTUP_WAIT_MS || 60000);
const STARTUP_POLL_MS = Number(process.env.STARTUP_POLL_MS || 1000);
const TARGET_NAMESPACE = process.env.TARGET_NAMESPACE || 'default';

// Safety configuration
const SAFETY_LIMITS = safety.loadSafetyLimits(process.env);
const ALLOWED_SELECTORS = (process.env.ALLOWED_SELECTORS || TARGET_LABEL).split(',').map(s => s.trim());
const ALLOWED_NAMESPACES = (process.env.ALLOWED_NAMESPACES || TARGET_NAMESPACE).split(',').map(s => s.trim());
const ALLOWED_WORKLOAD_TYPES = (process.env.ALLOWED_WORKLOAD_TYPES || 'deployment').split(',').map(s => s.trim());

// Demo mode isolation: three modes
// METRICS_SOURCE: 'prometheus' | 'simulated' (default: prometheus)
// EXECUTION_MODE: 'dry-run' | 'live' (default: dry-run for safety)
const METRICS_SOURCE = process.env.METRICS_SOURCE || 'prometheus';
const EXECUTION_MODE = process.env.EXECUTION_MODE || 'dry-run';
const DEMO_SAFE_MODE = process.env.DEMO_SAFE_MODE === 'true';
const DEMO_SAFE_METRICS = { latencyMs: 120, errorRatePercent: 0.2, cpuPercent: 5, memoryPercent: 20 };

// Validate execution mode
if (!['dry-run', 'live'].includes(EXECUTION_MODE)) {
    console.error(`[risk-engine] Invalid EXECUTION_MODE: ${EXECUTION_MODE}. Must be 'dry-run' or 'live'.`);
    process.exit(1);
}
if (!['prometheus', 'simulated'].includes(METRICS_SOURCE)) {
    console.error(`[risk-engine] Invalid METRICS_SOURCE: ${METRICS_SOURCE}. Must be 'prometheus' or 'simulated'.`);
    process.exit(1);
}

// Warn if live execution with simulated metrics (doesn't make sense)
if (EXECUTION_MODE === 'live' && METRICS_SOURCE === 'simulated') {
    console.warn('[risk-engine] WARNING: EXECUTION_MODE=live with METRICS_SOURCE=simulated — using fake metrics for real chaos!');
}

const WEIGHTS = loadWeights(process.env);
const WEIGHT_PROBLEM = weightWarning(process.env);

let lastDecision = {
    timestamp: null,
    rawMetrics: null,
    normalizedMetrics: null,
    rrs: null,
    systemState: 'UNKNOWN',
    decision: 'BLOCK_CHAOS',
    chaosAction: 'SKIPPED',
    safetyEvaluation: null,
};

// In-memory state for current cycle (supplemented by persistent ConfigMap)
let evaluating = false;
let currentExperimentId = null;

const metrics = engineMetrics.createMetrics();

function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

async function queryPrometheus(query) {
    let lastError = null;

    for (let attempt = 1; attempt <= QUERY_ATTEMPTS; attempt += 1) {
        try {
            const response = await axios.get(`${PROMETHEUS_URL}/api/v1/query`, {
                params: { query },
                timeout: QUERY_TIMEOUT_MS,
            });

            const result = response.data?.data?.result;
            if (!Array.isArray(result) || result.length === 0) {
                return { value: null, timestamp: null };
            }

            // Expect exactly one series from our aggregated queries
            if (result.length > 1) {
                console.warn(`[risk-engine] Query returned ${result.length} series, using first: ${query}`);
            }

            const sample = result[0].value;
            const value = Number(sample?.[1]);
            const timestamp = sample?.[0] ? Math.floor(Number(sample[0]) * 1000) : Date.now();

            return { value: Number.isFinite(value) ? value : null, timestamp };
        } catch (error) {
            lastError = error;
            if (attempt < QUERY_ATTEMPTS) {
                console.warn(
                    `[risk-engine] Prometheus query failed (attempt ${attempt}/${QUERY_ATTEMPTS}),` +
                    ` retrying in ${QUERY_RETRY_DELAY_MS}ms: ${query}`
                );
                console.warn(`[risk-engine] ${error.message}`);
                await sleep(QUERY_RETRY_DELAY_MS);
            }
        }
    }

    console.error(`[risk-engine] Prometheus query failed: ${query}`);
    console.error(`[risk-engine] ${lastError.message}`);
    return { value: null, timestamp: null };
}

async function waitForPrometheus() {
    const deadline = Date.now() + STARTUP_WAIT_MS;

    while (Date.now() < deadline) {
        try {
            await axios.get(`${PROMETHEUS_URL}/-/ready`, { timeout: QUERY_TIMEOUT_MS });
            console.log('[risk-engine] Prometheus is ready');
            return true;
        } catch {
            await sleep(STARTUP_POLL_MS);
        }
    }

    console.warn(
        `[risk-engine] Prometheus not ready after ${STARTUP_WAIT_MS}ms;` +
        ' starting the control loop anyway (cycles will fail closed).'
    );
    return false;
}

function buildQueries() {
    return {
        latencyMs: `histogram_quantile(0.95, sum(rate(${METRIC_PREFIX}_request_latency_ms_bucket[5m])) by (le))`,
        errorRatePercent:
            `(sum(rate(${METRIC_PREFIX}_request_errors_total[1m]))` +
            ` / clamp_min(sum(rate(${METRIC_PREFIX}_requests_total[1m])), 0.0001)) * 100`,
        cpuPercent: `avg(app_cpu_usage_percent{service="${SERVICE_LABEL}"})`,
        memoryPercent: `avg(app_memory_usage_percent{service="${SERVICE_LABEL}"})`,
    };
}

async function collectMetrics() {
    if (METRICS_SOURCE === 'simulated' || DEMO_SAFE_MODE) {
        console.log('[risk-engine] Simulated metrics active — using deterministic safe metrics');
        const now = Date.now();
        return {
            latencyMs: DEMO_SAFE_METRICS.latencyMs,
            errorRatePercent: DEMO_SAFE_METRICS.errorRatePercent,
            cpuPercent: DEMO_SAFE_METRICS.cpuPercent,
            memoryPercent: DEMO_SAFE_METRICS.memoryPercent,
            _timestamps: {
                latencyMs: now,
                errorRatePercent: now,
                cpuPercent: now,
                memoryPercent: now,
            },
        };
    }

    const queries = buildQueries();
    const [latency, errorRate, cpu, memory] = await Promise.all([
        queryPrometheus(queries.latencyMs),
        queryPrometheus(queries.errorRatePercent),
        queryPrometheus(queries.cpuPercent),
        queryPrometheus(queries.memoryPercent),
    ]);

    return {
        latencyMs: latency.value,
        errorRatePercent: errorRate.value,
        cpuPercent: cpu.value,
        memoryPercent: memory.value,
        _timestamps: {
            latencyMs: latency.timestamp,
            errorRatePercent: errorRate.timestamp,
            cpuPercent: cpu.timestamp,
            memoryPercent: memory.timestamp,
        },
    };
}

function hasObservability(metrics) {
    return (
        metrics.latencyMs !== null &&
        metrics.errorRatePercent !== null &&
        metrics.cpuPercent !== null &&
        metrics.memoryPercent !== null
    );
}

// Get replica status for target service
async function getReplicaStatus() {
    try {
        const deployment = await k8s.getDeployment(TARGET_SERVICE, TARGET_NAMESPACE);
        const pods = await k8s.listPods(TARGET_LABEL, TARGET_NAMESPACE);

        const readyReplicas = deployment.status?.readyReplicas || 0;
        const desiredReplicas = deployment.spec?.replicas || 0;
        const podItems = pods.items || [];

        const podDetails = podItems.map(pod => ({
            name: pod.metadata.name,
            ready: pod.status?.conditions?.some(c => c.type === 'Ready' && c.status === 'True') || false,
            deletionTimestamp: pod.metadata?.deletionTimestamp || null,
            creationTimestamp: pod.metadata?.creationTimestamp,
        }));

        return {
            ready: readyReplicas,
            total: desiredReplicas,
            pods: podDetails,
        };
    } catch (error) {
        console.error(`[risk-engine] Failed to get replica status: ${error.message}`);
        return null;
    }
}

// Get experiment state from persistent storage
async function getExperimentState() {
    try {
        const active = await k8s.getActiveExperiments();
        const recent = await k8s.getRecentExperiments(3600000); // last hour
        return {
            activeCount: active.length,
            recentExperiments: recent,
        };
    } catch (error) {
        console.error(`[risk-engine] Failed to get experiment state: ${error.message}`);
        return { activeCount: 0, recentExperiments: [] };
    }
}

// Get last chaos timestamp from persistent storage
async function getLastChaosAt() {
    try {
        return await k8s.getLastChaosAt();
    } catch (error) {
        console.error(`[risk-engine] Failed to get last chaos timestamp: ${error.message}`);
        return 0;
    }
}

// Get previous experiment recovery status
async function getPreviousExperiment() {
    try {
        const experiments = await k8s.getRecentExperiments(3600000);
        const completed = experiments.filter(e => e.status === 'completed').sort((a, b) => b.endTime - a.endTime);
        if (completed.length > 0) {
            return { recoveryConfirmed: completed[0].recoveryConfirmed === true };
        }
        return { recoveryConfirmed: true }; // No previous experiment = OK
    } catch {
        return { recoveryConfirmed: true };
    }
}

// Execute chaos injection (dry-run or live)
async function tryInjectChaos(decision, safetyEval) {
    if (decision !== 'ALLOW_CHAOS') {
        return 'SKIPPED';
    }

    if (!safetyEval.allowed) {
        return `BLOCKED_SAFETY:${safetyEval.reasons.join(',')}`;
    }

    const now = Date.now();

    // Generate experiment ID
    const experimentId = `exp-${now}-${Math.random().toString(36).substr(2, 9)}`;
    currentExperimentId = experimentId;

    // Record experiment start
    await k8s.recordExperimentStart({
        id: experimentId,
        targetSelector: TARGET_LABEL,
        namespace: TARGET_NAMESPACE,
        workloadType: 'deployment',
        rrs: lastDecision.rrs,
        systemState: lastDecision.systemState,
        safetyReasons: safetyEval.reasons,
    });

    try {
        if (EXECUTION_MODE === 'dry-run') {
            // Dry-run: simulate selection without deleting
            const selection = await k8s.selectTargetPod(TARGET_LABEL, TARGET_NAMESPACE);
            console.log(`[risk-engine] DRY-RUN: Would delete pod ${selection.podName}`);
            await k8s.recordExperimentEnd(experimentId, {
                status: 'dry-run',
                targetPod: selection.podName,
                action: 'SIMULATED_DELETE',
            });
            return `DRY_RUN_WOULD_DELETE:${selection.podName}`;
        }

        // Live execution: use Eviction API (respects PDB)
        const selection = await k8s.selectTargetPod(TARGET_LABEL, TARGET_NAMESPACE);
        console.log(`[risk-engine] Live execution: evicting pod ${selection.podName}`);

        try {
            await k8s.evictPod(selection.podName, TARGET_NAMESPACE);
        } catch (evictError) {
            if (evictError.statusCode === 429) {
                // PDB blocked the eviction
                await k8s.recordExperimentEnd(experimentId, {
                    status: 'blocked',
                    targetPod: selection.podName,
                    action: 'PDB_LIMIT',
                    error: 'PodDisruptionBudget prevented eviction',
                });
                return 'BLOCKED_PDB_LIMIT';
            }
            throw evictError;
        }

        // Record the injection timestamp
        await k8s.setLastChaosAt(now);

        // Verify recovery
        const deployment = await k8s.getDeployment(TARGET_SERVICE, TARGET_NAMESPACE);
        const expectedReady = deployment.spec?.replicas || 2;
        const recovery = await k8s.verifyPodRecovery(TARGET_LABEL, expectedReady, TARGET_NAMESPACE);

        await k8s.recordExperimentEnd(experimentId, {
            status: 'completed',
            targetPod: selection.podName,
            action: 'EVICTED_POD',
            recoveryConfirmed: recovery.recovered,
            recoveryDetails: recovery,
        });

        console.log(`[risk-engine] Chaos action executed: evicted pod ${selection.podName}, recovery: ${recovery.recovered ? 'confirmed' : 'timeout'}`);
        return `EVICTED_POD:${selection.podName}:${recovery.recovered ? 'recovered' : 'recovery_timeout'}`;

    } catch (error) {
        console.error(`[risk-engine] Chaos action failed: ${error.message}`);
        await k8s.recordExperimentEnd(experimentId, {
            status: 'failed',
            error: error.message,
        });
        return 'FAILED';
    } finally {
        currentExperimentId = null;
    }
}

async function evaluateRiskAndAct() {
    if (evaluating) {
        console.warn('[risk-engine] Previous cycle still running; skipping this tick.');
        return;
    }

    evaluating = true;
    try {
        await runCycle();
    } finally {
        evaluating = false;
    }
}

async function runCycle() {
    const rawMetrics = await collectMetrics();
    const metricTimestamps = rawMetrics._timestamps || {};

    // Check observability first (fail-closed)
    if (!hasObservability(rawMetrics)) {
        const safetyEval = {
            allowed: false,
            reasons: [safety.BLOCK_REASONS.METRICS_INCOMPLETE],
            details: { observability: { latencyMs: rawMetrics.latencyMs, errorRatePercent: rawMetrics.errorRatePercent, cpuPercent: rawMetrics.cpuPercent, memoryPercent: rawMetrics.memoryPercent } },
        };

        lastDecision = {
            timestamp: new Date().toISOString(),
            rawMetrics,
            normalizedMetrics: null,
            rrs: null,
            systemState: 'UNKNOWN',
            decision: 'BLOCK_CHAOS',
            chaosAction: 'BLOCKED_OBSERVABILITY_LOSS',
            safetyEvaluation: safetyEval,
        };
        console.error('[risk-engine] Observability degraded or lost; chaos BLOCKED (fail-closed).');
        engineMetrics.record(metrics, lastDecision);
        return;
    }

    // Run risk scoring (RRS)
    const normalizedMetrics = normalizeMetrics(rawMetrics);
    const rrs = calculateRRS(normalizedMetrics, WEIGHTS);
    const systemState = classifySystem(rrs);
    const riskDecision = decisionFromState(systemState);

    // Gather safety controller inputs
    const [replicaStatus, experimentState, lastChaosAt, previousExperiment] = await Promise.all([
        getReplicaStatus(),
        getExperimentState(),
        getLastChaosAt(),
        getPreviousExperiment(),
    ]);

    // Run safety evaluation (hard invariants)
    const safetyInput = {
        rawMetrics,
        metricTimestamps,
        replicaStatus,
        experimentState,
        lastChaosAt,
        targetSelector: TARGET_LABEL,
        namespace: TARGET_NAMESPACE,
        workloadType: 'deployment',
        previousExperiment,
        limits: SAFETY_LIMITS,
        allowedSelectors: ALLOWED_SELECTORS,
        allowedNamespaces: ALLOWED_NAMESPACES,
        allowedWorkloadTypes: ALLOWED_WORKLOAD_TYPES,
        executionMode: EXECUTION_MODE,
        demoMode: DEMO_SAFE_MODE,
    };

    const safetyEval = safety.evaluateSafety(safetyInput);

    // Final decision: RRS must be ALLOW_CHAOS AND safety must allow
    const finalDecision = (riskDecision === 'ALLOW_CHAOS' && safetyEval.allowed) ? 'ALLOW_CHAOS' : 'BLOCK_CHAOS';
    const chaosAction = await tryInjectChaos(finalDecision, safetyEval);

    lastDecision = {
        timestamp: new Date().toISOString(),
        rawMetrics,
        normalizedMetrics,
        rrs: Number(rrs.toFixed(2)),
        systemState,
        decision: finalDecision,
        chaosAction,
        safetyEvaluation: safetyEval,
    };

    console.log('-------------------------------------------------');
    console.log(`[risk-engine] Current Metrics: ${JSON.stringify(rawMetrics)}`);
    console.log(`[risk-engine] Current RRS: ${lastDecision.rrs}`);
    console.log(`[risk-engine] Current System State: ${systemState}`);
    console.log(`[risk-engine] Risk Decision: ${riskDecision}`);
    console.log(`[risk-engine] Safety Decision: ${safetyEval.allowed ? 'ALLOW' : 'BLOCK'} (${safetyEval.reasons.join(', ') || 'none'})`);
    console.log(`[risk-engine] Final Decision: ${finalDecision}`);
    console.log(`[risk-engine] Chaos Action: ${chaosAction}`);
    console.log('-------------------------------------------------');

    engineMetrics.record(metrics, lastDecision);
}

app.get('/health', (_req, res) => {
    res.json({ status: 'UP', service: 'risk-engine' });
});

app.get('/decision', (_req, res) => {
    res.json(lastDecision);
});

app.get('/metrics', (_req, res) => {
    res.set('Content-Type', 'text/plain; version=0.0.4; charset=utf-8');
    res.end(engineMetrics.render(metrics));
});

// New endpoint: safety evaluation details
app.get('/safety', (_req, res) => {
    res.json(lastDecision.safetyEvaluation || { evaluatedAt: null, allowed: false, reasons: ['NOT_EVALUATED_YET'] });
});

// New endpoint: experiment history
app.get('/experiments', async (_req, res) => {
    try {
        const experiments = await k8s.getExperiments();
        res.json(experiments);
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

app.listen(port, () => {
    console.log(`[risk-engine] listening on port ${port}`);
    console.log(`[risk-engine] Prometheus URL: ${PROMETHEUS_URL}`);
    console.log(`[risk-engine] Check interval: ${CHECK_INTERVAL_MS}ms`);
    console.log(`[risk-engine] Chaos target selector: ${TARGET_LABEL}`);
    console.log(`[risk-engine] Target namespace: ${TARGET_NAMESPACE}`);
    console.log(`[risk-engine] Gating on metric prefix: ${METRIC_PREFIX} (service="${SERVICE_LABEL}")`);
    console.log(`[risk-engine] METRICS_SOURCE: ${METRICS_SOURCE}`);
    console.log(`[risk-engine] EXECUTION_MODE: ${EXECUTION_MODE}`);
    console.log(`[risk-engine] DEMO_SAFE_MODE: ${DEMO_SAFE_MODE}`);
    console.log(`[risk-engine] Safety limits: ${JSON.stringify(SAFETY_LIMITS)}`);
    console.log(`[risk-engine] Allowed selectors: ${ALLOWED_SELECTORS.join(', ')}`);
    console.log(`[risk-engine] Allowed namespaces: ${ALLOWED_NAMESPACES.join(', ')}`);
    console.log(`[risk-engine] Allowed workload types: ${ALLOWED_WORKLOAD_TYPES.join(', ')}`);

    if (WEIGHT_PROBLEM) {
        console.warn(`[risk-engine] WARNING: ${WEIGHT_PROBLEM}`);
    }
    console.log(`[risk-engine] Weights: ${JSON.stringify(WEIGHTS)}`);

    const loop = () => {
        evaluateRiskAndAct();
        setInterval(evaluateRiskAndAct, CHECK_INTERVAL_MS);
    };

    waitForPrometheus().then(loop);
});