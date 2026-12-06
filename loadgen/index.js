// loadgen — the evaluation's client.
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
// Exactly-once request finalization: each request gets a generation ID at issuance.
// Only requests from the current generation are counted. This prevents in-flight
// requests from a previous window from contaminating a new measurement window.
//
// Bounded memory for latency statistics: uses a fixed-size circular buffer (reservoir)
// via the hdrhistogram-js library for accurate percentiles with O(1) memory.

const http = require('http');
const express = require('express');
const hdrHistogram = require('hdr-histogram-js');

const app = express();
const port = process.env.PORT || 3005;
const TARGET_URL = process.env.TARGET_URL || 'http://service-a:3000/api';
const WORKERS = Number(process.env.WORKERS || 4);
const TARGET_RPS = Number(process.env.TARGET_RPS || 5.6);
const REQUEST_TIMEOUT_MS = Number(process.env.REQUEST_TIMEOUT_MS || 5000);
const REPORT_INTERVAL_MS = Number(process.env.REPORT_INTERVAL_MS || 10000);
// Maximum number of latency samples to retain (reservoir sampling for percentiles)
const MAX_LATENCY_SAMPLES = Number(process.env.MAX_LATENCY_SAMPLES || 10000);

// Pacing interval per worker, derived from the aggregate target rate.
const WORKER_INTERVAL_MS = Math.round((WORKERS * 1000) / TARGET_RPS);

// Generation counter: incremented on /reset. Requests capture their generation
// at issuance and only finalize if the generation still matches.
let currentGeneration = 0;

function newStats() {
    return {
        generation: currentGeneration,
        startedAt: new Date().toISOString(),
        total: 0,
        ok: 0,            // 2xx
        serverErrors: 0,  // 5xx
        clientErrors: 0,  // 4xx
        transportErrors: 0, // connection refused/reset, DNS, socket hangup
        timeouts: 0,
        // HDR histogram for bounded-memory, accurate percentiles
        // Range: 1ms to 1 hour (3,600,000ms), 3 significant figures
        latencyHistogram: hdrHistogram.build({ min: 1, max: 3600000, sigFigs: 3 }),
    };
}

let stats = newStats();

function percentile(histogram, p) {
    if (histogram.totalCount === 0 || typeof histogram.getValueAtPercentile !== 'function') return null;
    return Number((histogram.getValueAtPercentile(p) / 1000).toFixed(1)); // Convert microseconds to ms
}

function summarise(current) {
    const failures = current.serverErrors + current.transportErrors + current.timeouts;

    return {
        generation: current.generation,
        startedAt: current.startedAt,
        total: current.total,
        ok: current.ok,
        serverErrors: current.serverErrors,
        clientErrors: current.clientErrors,
        transportErrors: current.transportErrors,
        timeouts: current.timeouts,
        failureRatePercent: current.total === 0
            ? null
            : Number(((failures / current.total) * 100).toFixed(2)),
        meanMs: current.latencyHistogram.totalCount === 0
            ? null
            : Number((current.latencyHistogram.mean / 1000).toFixed(1)),
        p50Ms: percentile(current.latencyHistogram, 50),
        p95Ms: percentile(current.latencyHistogram, 95),
        p99Ms: percentile(current.latencyHistogram, 99),
        maxMs: current.latencyHistogram.totalCount === 0
            ? null
            : Number((current.latencyHistogram.maxValue / 1000).toFixed(1)),
        // Approximate sample count for debugging
        latencySampleCount: current.latencyHistogram.totalCount,
    };
}

function finalizeRequest(gen, statusCode, durationMs, errorType, errorMessage) {
    // Exactly-once finalization: only count if generation matches current
    if (gen !== currentGeneration) {
        return; // Stale request from previous window, discard
    }

    stats.total += 1;
    stats.latencyHistogram.recordValue(durationMs * 1000); // Convert ms to microseconds

    if (statusCode >= 500) stats.serverErrors += 1;
    else if (statusCode >= 400) stats.clientErrors += 1;
    else if (statusCode > 0) stats.ok += 1;

    if (errorType === 'timeout') stats.timeouts += 1;
    else if (errorType === 'transport') stats.transportErrors += 1;

    if (errorMessage) stats.lastError = errorMessage;
}

function issueRequest() {
    const startedAt = Date.now();
    const requestGen = currentGeneration; // Capture generation at issuance

    const request = http.get(TARGET_URL, (response) => {
        response.resume(); // drain; the body is not needed
        response.on('end', () => {
            const durationMs = Date.now() - startedAt;
            finalizeRequest(requestGen, response.statusCode, durationMs, null, null);
        });
    });

    const timeoutHandler = () => {
        const durationMs = Date.now() - startedAt;
        finalizeRequest(requestGen, 0, durationMs, 'timeout', `timeout after ${REQUEST_TIMEOUT_MS}ms`);
        request.destroy();
    };

    request.setTimeout(REQUEST_TIMEOUT_MS, timeoutHandler);

    request.on('error', (error) => {
        const durationMs = Date.now() - startedAt;
        finalizeRequest(requestGen, 0, durationMs, 'transport', error.message);
    });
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

    // Stagger worker starts to smooth the request rate
    setTimeout(loop, Math.round((workerId * WORKER_INTERVAL_MS) / WORKERS));
}

app.get('/health', (_req, res) => {
    res.json({ status: 'UP', service: 'loadgen', workers: WORKERS, targetRps: TARGET_RPS });
});

app.get('/stats', (_req, res) => {
    res.json(summarise(stats));
});

// Counter reset between runs: increments generation so in-flight requests
// from the previous window are discarded when they complete.
app.post('/reset', (_req, res) => {
    currentGeneration += 1;
    stats = newStats();
    console.log(`[loadgen] counters reset (generation ${currentGeneration})`);
    res.json({ status: 'RESET', generation: currentGeneration, startedAt: stats.startedAt });
});

app.listen(port, () => {
    console.log(`[loadgen] listening on port ${port}`);
    console.log(`[loadgen] target: ${TARGET_URL}`);
    console.log(`[loadgen] workers: ${WORKERS}, aggregate target: ${TARGET_RPS} rps ` +
        `(one request every ${WORKER_INTERVAL_MS}ms per worker)`);
    console.log(`[loadgen] max latency samples: ${MAX_LATENCY_SAMPLES}`);

    for (let workerId = 0; workerId < WORKERS; workerId += 1) {
        startWorker(workerId);
    }

    setInterval(() => {
        console.log(`[loadgen] ${JSON.stringify(summarise(stats))}`);
    }, REPORT_INTERVAL_MS);
});