// loadgen — the evaluation's client.
//
// Four workers issue requests against the Service A DNS name, which resolves to
// the Service rather than a pod. That matters for the experiment: the generator
// keeps running across every pod deletion, and the offered workload is identical
// in every arm, so differences in client-visible outcomes are attributable to
// the chaos policy and not to the load.
//
// Every request records its HTTP status and duration, so failures that never
// reach the service (connection reset while a pod is terminating, timeouts) are
// counted rather than inferred from server-side counters.
//
// Express is the only dependency, matching the other services; the HTTP client
// is Node's built-in, so the measurement instrument itself adds no library
// behaviour to the system under test.

const http = require('http');
const express = require('express');

const app = express();
const port = process.env.PORT || 3005;
const TARGET_URL = process.env.TARGET_URL || 'http://service-a:3000/api';
const WORKERS = Number(process.env.WORKERS || 4);
const TARGET_RPS = Number(process.env.TARGET_RPS || 5.6);
const REQUEST_TIMEOUT_MS = Number(process.env.REQUEST_TIMEOUT_MS || 5000);
const REPORT_INTERVAL_MS = Number(process.env.REPORT_INTERVAL_MS || 10000);

// Pacing interval per worker, derived from the aggregate target rate.
const WORKER_INTERVAL_MS = Math.round((WORKERS * 1000) / TARGET_RPS);

let stats = newStats();

function newStats() {
    return {
        startedAt: new Date().toISOString(),
        total: 0,
        ok: 0,            // 2xx
        serverErrors: 0,  // 5xx
        clientErrors: 0,  // 4xx
        transportErrors: 0, // connection refused/reset, DNS, socket hangup
        timeouts: 0,
        durations: [],    // every observed request duration, in ms
        lastError: null,
    };
}

function percentile(sorted, p) {
    if (sorted.length === 0) return null;
    const index = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1);
    return Number(sorted[index].toFixed(1));
}

function summarise(current) {
    const sorted = [...current.durations].sort((a, b) => a - b);
    const failures = current.serverErrors + current.transportErrors + current.timeouts;

    return {
        startedAt: current.startedAt,
        total: current.total,
        ok: current.ok,
        serverErrors: current.serverErrors,
        clientErrors: current.clientErrors,
        transportErrors: current.transportErrors,
        timeouts: current.timeouts,
        // The headline comparison: a request the client could not complete
        // successfully, however it failed.
        failureRatePercent: current.total === 0
            ? null
            : Number(((failures / current.total) * 100).toFixed(2)),
        meanMs: sorted.length === 0
            ? null
            : Number((sorted.reduce((sum, d) => sum + d, 0) / sorted.length).toFixed(1)),
        p50Ms: percentile(sorted, 50),
        p95Ms: percentile(sorted, 95),
        p99Ms: percentile(sorted, 99),
        maxMs: sorted.length === 0 ? null : Number(sorted[sorted.length - 1].toFixed(1)),
        lastError: current.lastError,
    };
}

// Cumulative per-outcome counts for Prometheus. Unlike `stats`, these are never
// reset by /reset, so rate() over them stays continuous across campaign runs.
const OUTCOMES = ['ok', 'serverErrors', 'clientErrors', 'transportErrors', 'timeouts'];
const lifetime = Object.fromEntries(OUTCOMES.map((outcome) => [outcome, 0]));

function issueRequest() {
    const startedAt = Date.now();
    let settled = false;

    // Exactly one outcome per request. Destroying a timed-out request also emits
    // 'error' (socket hang up), which would otherwise count it a second time as
    // a transport error.
    const settle = (outcome, errorMessage) => {
        if (settled) return;
        settled = true;
        stats.total += 1;
        stats[outcome] += 1;
        lifetime[outcome] += 1;
        if (errorMessage) stats.lastError = errorMessage;
        stats.durations.push(Date.now() - startedAt);
    };

    const request = http.get(TARGET_URL, (response) => {
        let outcome = 'ok';
        if (response.statusCode >= 500) outcome = 'serverErrors';
        else if (response.statusCode >= 400) outcome = 'clientErrors';

        response.resume(); // drain; the body is not needed
        response.on('end', () => settle(outcome));
    });

    request.setTimeout(REQUEST_TIMEOUT_MS, () => {
        // A request that outlives its budget is a client-visible failure even
        // though no response arrived.
        settle('timeouts', `timeout after ${REQUEST_TIMEOUT_MS}ms`);
        request.destroy();
    });

    request.on('error', (error) => settle('transportErrors', error.message));
}

function startWorker(workerId) {
    const loop = () => {
        const cycleStart = Date.now();
        issueRequest();

        // Hold the aggregate rate steady: sleep whatever remains of this
        // worker's share of the interval, regardless of how long the request
        // itself took.
        const elapsed = Date.now() - cycleStart;
        setTimeout(loop, Math.max(0, WORKER_INTERVAL_MS - elapsed));
    };

    setTimeout(loop, Math.round((workerId * WORKER_INTERVAL_MS) / WORKERS));
}

app.get('/health', (_req, res) => {
    res.json({ status: 'UP', service: 'loadgen', workers: WORKERS, targetRps: TARGET_RPS });
});

app.get('/stats', (_req, res) => {
    res.json(summarise(stats));
});

// Client-visible outcomes in Prometheus text format, so failures caused by pod
// deletion (which never reach Service A's own counters) are observable.
app.get('/metrics', (_req, res) => {
    const lines = [
        '# HELP loadgen_requests_total Requests completed by the load generator, by outcome',
        '# TYPE loadgen_requests_total counter',
        ...OUTCOMES.map((outcome) => `loadgen_requests_total{outcome="${outcome}"} ${lifetime[outcome]}`),
    ];
    res.set('Content-Type', 'text/plain; version=0.0.4; charset=utf-8');
    res.end(`${lines.join('\n')}\n`);
});

// Counter reset between runs, so each arm's window is measured independently.
app.post('/reset', (_req, res) => {
    stats = newStats();
    console.log('[loadgen] counters reset');
    res.json({ status: 'RESET', startedAt: stats.startedAt });
});

app.listen(port, () => {
    console.log(`[loadgen] listening on port ${port}`);
    console.log(`[loadgen] target: ${TARGET_URL}`);
    console.log(`[loadgen] workers: ${WORKERS}, aggregate target: ${TARGET_RPS} rps `
        + `(one request every ${WORKER_INTERVAL_MS}ms per worker)`);

    for (let workerId = 0; workerId < WORKERS; workerId += 1) {
        startWorker(workerId);
    }

    setInterval(() => {
        console.log(`[loadgen] ${JSON.stringify(summarise(stats))}`);
    }, REPORT_INTERVAL_MS);
});
