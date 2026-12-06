const express = require('express');
const client = require('prom-client');
const { createCpuSampler, sampleMemoryPercent } = require('./resource-metrics');

const app = express();
const port = process.env.PORT || 3001;
const FAILURE_RATE = Math.min(Math.max(Number(process.env.FAILURE_RATE || 0.0), 0), 1);

const register = new client.Registry();
client.collectDefaultMetrics({ register, prefix: 'service_b_' });
register.setDefaultLabels({ service: 'service-b' });

const workerCycles = new client.Counter({
    name: 'service_b_worker_cycles_total',
    help: 'Total worker cycles executed',
    registers: [register],
});

const workRequestCounter = new client.Counter({
    name: 'service_b_work_requests_total',
    help: 'Total /work requests received',
    registers: [register],
});

const workErrorCounter = new client.Counter({
    name: 'service_b_work_errors_total',
    help: 'Total /work errors',
    registers: [register],
});

const workLatencyHistogram = new client.Histogram({
    name: 'service_b_work_latency_ms',
    help: 'Latency of /work endpoint',
    buckets: [10, 25, 50, 100, 200, 500, 1000],
    registers: [register],
});

const cpuGauge = new client.Gauge({
    name: 'app_cpu_usage_percent',
    help: 'Approximate process CPU usage percent',
    labelNames: ['service'],
    registers: [register],
});

const memoryGauge = new client.Gauge({
    name: 'app_memory_usage_percent',
    help: 'Approximate process memory usage percent',
    labelNames: ['service'],
    registers: [register],
});

const workerLoadGauge = new client.Gauge({
    name: 'service_b_worker_load_score',
    help: 'Synthetic worker load score',
    registers: [register],
});

const sampleCpuPercent = createCpuSampler();

function updateResourceMetrics() {
    const cpuPercent = sampleCpuPercent();
    const memoryPercent = sampleMemoryPercent();

    cpuGauge.set({ service: 'service-b' }, Number(cpuPercent.toFixed(2)));

    // Only set memory gauge if we have a valid measurement (not NaN)
    if (Number.isFinite(memoryPercent)) {
        memoryGauge.set({ service: 'service-b' }, Number(memoryPercent.toFixed(2)));
    } else {
        // No memory limit set - don't report a misleading value
    }
}

function simulateWorkerCycle() {
    workerCycles.inc();
    const load = 30 + Math.floor(Math.random() * 70);
    workerLoadGauge.set(load);

    const busyMs = 20 + Math.floor(Math.random() * 80);
    const start = Date.now();
    while (Date.now() - start < busyMs) {
        Math.sqrt(Math.random() * 9999);
    }
}

setInterval(() => {
    simulateWorkerCycle();
    updateResourceMetrics();
}, 3000);

updateResourceMetrics();

// Idempotent work endpoint for Service A dependency
app.get('/work', (req, res) => {
    workRequestCounter.inc();

    const traceId = req.headers['x-trace-id'] || 'unknown';
    const requestId = req.headers['x-request-id'] || 'unknown';
    const startTime = Date.now();

    // Simulate work
    const workDurationMs = Math.floor(Math.random() * 100) + 10;
    const busyStart = Date.now();
    while (Date.now() - busyStart < workDurationMs) {
        Math.sqrt(Math.random() * 9999);
    }

    const totalLatencyMs = Date.now() - startTime;
    workLatencyHistogram.observe(totalLatencyMs);

    // Simulate failure
    if (Math.random() < FAILURE_RATE) {
        workErrorCounter.inc();
        return res.status(500).json({
            service: 'service-b',
            ok: false,
            message: 'Simulated work failure',
            workDurationMs,
            totalLatencyMs,
            traceId,
            requestId,
        });
    }

    res.json({
        service: 'service-b',
        ok: true,
        message: 'Work completed',
        workDurationMs,
        totalLatencyMs,
        traceId,
        requestId,
        timestamp: new Date().toISOString(),
    });
});

app.get('/health', (_req, res) => {
    res.json({ status: 'UP', service: 'service-b' });
});

app.get('/metrics', async (_req, res) => {
    res.set('Content-Type', register.contentType);
    res.end(await register.metrics());
});

app.listen(port, () => {
    console.log(`[service-b] listening on port ${port}`);
    console.log(`[service-b] failure rate: ${FAILURE_RATE}`);
});