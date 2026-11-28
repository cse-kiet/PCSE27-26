const express = require('express');
const axios = require('axios');
const { execFile } = require('child_process');
const { promisify } = require('util');

const execFileAsync = promisify(execFile);

const {
    loadWeights,
    weightWarning,
    normalizeMetrics,
    calculateRRS,
    classifySystem,
    decisionFromState,
} = require('./risk-core');
const engineMetrics = require('./metrics');

const app = express();
const port = process.env.PORT || 3002;

const PROMETHEUS_URL = process.env.PROMETHEUS_URL || 'http://prometheus:9090';
// One knob identifies the service under test: the metric names, the metric
// `service` label and the default chaos selector are all derived from it, so
// they cannot drift apart (gating on one service's health while deleting
// another's pods).
const TARGET_SERVICE = process.env.TARGET_SERVICE || 'service-a';
const METRIC_PREFIX = process.env.METRIC_PREFIX || TARGET_SERVICE.replace(/-/g, '_');
const SERVICE_LABEL = process.env.SERVICE_LABEL || TARGET_SERVICE;
const TARGET_LABEL = process.env.CHAOS_TARGET_LABEL || `app=${TARGET_SERVICE}`;
const CHECK_INTERVAL_MS = Number(process.env.CHECK_INTERVAL_MS || 30000);
const CHAOS_COOLDOWN_MS = Number(process.env.CHAOS_COOLDOWN_MS || 90000);
const QUERY_TIMEOUT_MS = Number(process.env.QUERY_TIMEOUT_MS || 5000);
// One slow query must not be enough to call the system unobservable: a single
// 5s hiccup (TSDB compaction, a cold scrape) would otherwise turn an entire
// cycle into a fail-closed block. Worst case per cycle stays inside the check
// interval -- the four queries run in parallel, so 3 attempts * 5s + 2 delays
// is ~16s against a 30s interval.
const QUERY_ATTEMPTS = Number(process.env.QUERY_ATTEMPTS || 3);
const QUERY_RETRY_DELAY_MS = Number(process.env.QUERY_RETRY_DELAY_MS || 500);
// Prometheus and this process are scaled up together, but this container binds
// its port in about a second while Prometheus needs several. Waiting for
// /-/ready before the first cycle keeps that race out of the decision log
// instead of opening every deploy with a guaranteed BLOCKED_OBSERVABILITY_LOSS.
const STARTUP_WAIT_MS = Number(process.env.STARTUP_WAIT_MS || 60000);
const STARTUP_POLL_MS = Number(process.env.STARTUP_POLL_MS || 1000);
// The chaos call is bounded too: an unreachable API server must not stall the
// cycle indefinitely. kubectl runs asynchronously, so /health and /decision
// keep serving while it does.
const KUBECTL_TIMEOUT_MS = Number(process.env.KUBECTL_TIMEOUT_MS || 10000);
// With no traffic the error rate reads 0 and latency reads nothing, which would
// score as SAFE. An idle service is not evidence of health, so below this rate
// the cycle blocks instead of injecting.
const MIN_REQUEST_RPS = Number(process.env.MIN_REQUEST_RPS || 0.5);
// Deleting a pod must leave at least one Ready replica serving. With fewer than
// this many Ready, non-terminating pods the injection is skipped.
const MIN_READY_PODS = Number(process.env.MIN_READY_PODS || 2);
const WEIGHTS = loadWeights(process.env);
const WEIGHT_PROBLEM = weightWarning(process.env);

// When true, skip Prometheus and feed deterministic low-risk metrics so the
// full SAFE -> ALLOW_CHAOS -> DELETED_POD -> self-heal cycle is reproducible
// for a demo, independent of live conditions.
const DEMO_SAFE_MODE = process.env.DEMO_SAFE_MODE === 'true';
const DEMO_SAFE_METRICS = {
    latencyMs: 120, errorRatePercent: 0.2, cpuPercent: 5, memoryPercent: 20, requestRps: 5,
};

let lastDecision = {
    timestamp: null,
    rawMetrics: null,
    normalizedMetrics: null,
    rrs: null,
    systemState: 'UNKNOWN',
    decision: 'BLOCK_CHAOS',
    chaosAction: 'SKIPPED',
};

let lastChaosAt = 0;

// Exported to /metrics so the gate's own decisions are graphable.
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
                return null;
            }

            const value = Number(result[0].value?.[1]);
            return Number.isFinite(value) ? value : null;
        } catch (error) {
            lastError = error;
            if (attempt < QUERY_ATTEMPTS) {
                console.warn(
                    `[risk-engine] Prometheus query failed (attempt ${attempt}/${QUERY_ATTEMPTS}),`
                    + ` retrying in ${QUERY_RETRY_DELAY_MS}ms: ${query}`,
                );
                console.warn(`[risk-engine] ${error.message}`);
                await sleep(QUERY_RETRY_DELAY_MS);
            }
        }
    }

    console.error(`[risk-engine] Prometheus query failed: ${query}`);
    console.error(`[risk-engine] ${lastError.message}`);
    return null;
}

// Prometheus exposes /-/ready, which answers 200 only once the query API can
// serve. Polling it through the same Service URL the queries use is the
// precondition the gate actually cares about, so readiness and querying cannot
// disagree about what "up" means.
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

    // Not fatal: the cycles that follow fail closed and say so on their own. A
    // gate that runs and reports UNKNOWN is more useful than one that never
    // starts because a dependency is missing.
    console.warn(
        `[risk-engine] Prometheus not ready after ${STARTUP_WAIT_MS}ms;`
        + ' starting the control loop anyway (cycles will fail closed).',
    );
    return false;
}

// Latency is the true mean over the last minute across every replica, taken
// from the histogram's _sum/_count. The last-request gauge was one sample per
// scrape, and without an outer aggregation it returned one series per pod, of
// which only the first was read.
function buildQueries() {
    return {
        latencyMs:
            `sum(rate(${METRIC_PREFIX}_request_latency_ms_sum[1m]))` +
            ` / clamp_min(sum(rate(${METRIC_PREFIX}_request_latency_ms_count[1m])), 0.0001)`,
        requestRps: `sum(rate(${METRIC_PREFIX}_requests_total[1m]))`,
        errorRatePercent:
            `(sum(rate(${METRIC_PREFIX}_request_errors_total[1m]))` +
            ` / clamp_min(sum(rate(${METRIC_PREFIX}_requests_total[1m])), 0.0001)) * 100`,
        cpuPercent: `avg(app_cpu_usage_percent{service="${SERVICE_LABEL}"})`,
        memoryPercent: `avg(app_memory_usage_percent{service="${SERVICE_LABEL}"})`,
    };
}

async function collectMetrics() {
    if (DEMO_SAFE_MODE) {
        console.log('[risk-engine] DEMO_SAFE_MODE active — using deterministic safe metrics');
        return { ...DEMO_SAFE_METRICS };
    }

    const queries = buildQueries();
    const [latencyMs, errorRatePercent, cpuPercent, memoryPercent, requestRps] = await Promise.all([
        queryPrometheus(queries.latencyMs),
        queryPrometheus(queries.errorRatePercent),
        queryPrometheus(queries.cpuPercent),
        queryPrometheus(queries.memoryPercent),
        queryPrometheus(queries.requestRps),
    ]);

    return { latencyMs, errorRatePercent, cpuPercent, memoryPercent, requestRps };
}

// Fail-closed: any metric we cannot observe means we cannot confirm the system
// is healthy enough to absorb a fault, so chaos must be blocked.
function hasObservability(metrics) {
    return (
        metrics.latencyMs !== null &&
        metrics.errorRatePercent !== null &&
        metrics.cpuPercent !== null &&
        metrics.memoryPercent !== null &&
        metrics.requestRps !== null
    );
}

// A cycle can outlast the interval (four query timeouts plus a bounded kubectl
// call). Without this guard two overlapping cycles could both read an expired
// cooldown before either records its injection, deleting two pods from one
// window. An overlapping tick is dropped, not queued.
let evaluating = false;

async function evaluateRiskAndAct() {
    if (evaluating) {
        console.warn('[risk-engine] Previous cycle still running; skipping this tick.');
        return;
    }

    evaluating = true;
    try {
        await runCycle();
    } catch (error) {
        // A cycle that throws must not take the controller down; the next tick
        // starts from a clean evaluation.
        console.error(`[risk-engine] Cycle failed: ${error.message}`);
    } finally {
        evaluating = false;
    }
}

async function runCycle() {
    const rawMetrics = await collectMetrics();

    if (!hasObservability(rawMetrics)) {
        lastDecision = {
            timestamp: new Date().toISOString(),
            rawMetrics,
            normalizedMetrics: null,
            rrs: null,
            systemState: 'UNKNOWN',
            decision: 'BLOCK_CHAOS',
            chaosAction: 'BLOCKED_OBSERVABILITY_LOSS',
        };
        console.error('[risk-engine] Observability degraded or lost; chaos BLOCKED (fail-closed).');
        engineMetrics.record(metrics, lastDecision);
        return;
    }

    if (rawMetrics.requestRps < MIN_REQUEST_RPS) {
        lastDecision = {
            timestamp: new Date().toISOString(),
            rawMetrics,
            normalizedMetrics: null,
            rrs: null,
            systemState: 'UNKNOWN',
            decision: 'BLOCK_CHAOS',
            chaosAction: 'BLOCKED_NO_TRAFFIC',
        };
        console.error(
            `[risk-engine] Request rate ${rawMetrics.requestRps.toFixed(2)} rps is below`
            + ` ${MIN_REQUEST_RPS} rps; chaos BLOCKED_NO_TRAFFIC (fail-closed).`,
        );
        engineMetrics.record(metrics, lastDecision);
        return;
    }

    const normalizedMetrics = normalizeMetrics(rawMetrics);
    const rrs = calculateRRS(normalizedMetrics, WEIGHTS);
    const systemState = classifySystem(rrs);
    const decision = decisionFromState(systemState);
    const chaosAction = await tryInjectChaos(decision);

    lastDecision = {
        timestamp: new Date().toISOString(),
        rawMetrics,
        normalizedMetrics,
        rrs: Number(rrs.toFixed(2)),
        systemState,
        decision,
        chaosAction,
    };

    console.log('-------------------------------------------------');
    console.log(`[risk-engine] Current Metrics: ${JSON.stringify(rawMetrics)}`);
    console.log(`[risk-engine] Current RRS: ${lastDecision.rrs}`);
    console.log(`[risk-engine] Current System State: ${systemState}`);
    console.log(`[risk-engine] Chaos Decision: ${decision}`);
    console.log(`[risk-engine] Chaos Action: ${chaosAction}`);
    console.log('-------------------------------------------------');
    engineMetrics.record(metrics, lastDecision);
}

// All kubectl access goes through execFile with an argument array: no shell is
// spawned, so a selector or pod name can never be interpreted as shell syntax,
// and every call is bounded by a timeout.
async function kubectl(args) {
    const { stdout } = await execFileAsync('kubectl', args, {
        encoding: 'utf-8',
        timeout: KUBECTL_TIMEOUT_MS,
        killSignal: 'SIGKILL',
    });
    return stdout;
}

function isReady(pod) {
    const conditions = pod.status?.conditions || [];
    return conditions.some((c) => c.type === 'Ready' && c.status === 'True');
}

// Returns the pod to delete, or null when deleting one would leave fewer than
// one Ready replica. Pods already terminating are excluded so a slow deletion
// from the previous injection is never counted as serving capacity.
async function pickTargetPod() {
    const list = JSON.parse(await kubectl(['get', 'pods', '-l', TARGET_LABEL, '-o', 'json']));
    const candidates = (list.items || [])
        .filter((pod) => !pod.metadata.deletionTimestamp && isReady(pod))
        .map((pod) => pod.metadata.name)
        .sort();

    if (candidates.length === 0) {
        throw new Error(`No Ready pod found for selector: ${TARGET_LABEL}`);
    }
    return candidates.length >= MIN_READY_PODS ? candidates[0] : null;
}

async function tryInjectChaos(decision) {
    if (decision !== 'ALLOW_CHAOS') {
        return 'SKIPPED';
    }

    const now = Date.now();
    if (now - lastChaosAt < CHAOS_COOLDOWN_MS) {
        return 'SKIPPED_COOLDOWN';
    }

    try {
        const deletedPod = await pickTargetPod();
        if (deletedPod === null) {
            return 'SKIPPED_INSUFFICIENT_REPLICAS';
        }
        await kubectl(['delete', 'pod', deletedPod, '--wait=false']);
        lastChaosAt = now;
        console.log(`[risk-engine] Chaos action executed: deleted pod ${deletedPod}`);
        return `DELETED_POD:${deletedPod}`;
    } catch (error) {
        console.error(`[risk-engine] Chaos action failed: ${error.message}`);
        return 'FAILED';
    }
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

app.listen(port, () => {
    console.log(`[risk-engine] listening on port ${port}`);
    console.log(`[risk-engine] Prometheus URL: ${PROMETHEUS_URL}`);
    console.log(`[risk-engine] Check interval: ${CHECK_INTERVAL_MS}ms`);
    console.log(`[risk-engine] Chaos target selector: ${TARGET_LABEL}`);
    console.log(`[risk-engine] Gating on metric prefix: ${METRIC_PREFIX} (service="${SERVICE_LABEL}")`);
    console.log(`[risk-engine] DEMO_SAFE_MODE: ${DEMO_SAFE_MODE}`);
    console.log(`[risk-engine] Minimum traffic: ${MIN_REQUEST_RPS} rps, minimum Ready pods: ${MIN_READY_PODS}`);

    if (WEIGHT_PROBLEM) {
        console.warn(`[risk-engine] WARNING: ${WEIGHT_PROBLEM}`);
    }
    console.log(`[risk-engine] Weights: ${JSON.stringify(WEIGHTS)}`);

    const loop = () => {
        evaluateRiskAndAct();
        setInterval(evaluateRiskAndAct, CHECK_INTERVAL_MS);
    };

    // /health and /decision are already serving: the wait below is asynchronous
    // and does not block the event loop, so the pod stays reachable while
    // Prometheus comes up.
    waitForPrometheus().then(loop);
});
