const express = require('express');
const http = require('http');
const client = require('prom-client');
const { createCpuSampler, sampleMemoryPercent } = require('./resource-metrics');

const app = express();
const port = process.env.PORT || 3000;
const FAILURE_RATE = Math.min(Math.max(Number(process.env.FAILURE_RATE || 0.05), 0), 1);

// Service B dependency configuration
const SERVICE_B_URL = process.env.SERVICE_B_URL || 'http://service-b:3001';
const DEPENDENCY_TIMEOUT_MS = Number(process.env.DEPENDENCY_TIMEOUT_MS || 2000);
const DEPENDENCY_MAX_RETRIES = Number(process.env.DEPENDENCY_MAX_RETRIES || 2);
const DEPENDENCY_RETRY_DELAY_MS = Number(process.env.DEPENDENCY_RETRY_DELAY_MS || 100);

const register = new client.Registry();
client.collectDefaultMetrics({ register, prefix: 'service_a_' });
register.setDefaultLabels({ service: 'service-a' });

const requestCounter = new client.Counter({
    name: 'service_a_requests_total',
    help: 'Total number of /api requests',
    registers: [register],
});

const errorCounter = new client.Counter({
    name: 'service_a_request_errors_total',
    help: 'Total number of simulated /api errors',
    registers: [register],
});

const latencyHistogram = new client.Histogram({
    name: 'service_a_request_latency_ms',
    help: 'Latency of /api in milliseconds',
    buckets: [25, 50, 100, 200, 300, 500, 1000, 2000],
    registers: [register],
});

const latencyGauge = new client.Gauge({
    name: 'service_a_last_request_latency_ms',
    help: 'Last observed /api latency in milliseconds',
    registers: [register],
});

// Dependency metrics
const dependencyRequestCounter = new client.Counter({
    name: 'service_a_dependency_requests_total',
    help: 'Total requests to Service B',
    labelNames: ['status'], // success, error, timeout
    registers: [register],
});

const dependencyLatencyHistogram = new client.Histogram({
    name: 'service_a_dependency_latency_ms',
    help: 'Latency of dependency calls to Service B',
    buckets: [10, 25, 50, 100, 200, 500, 1000, 2000],
    registers: [register],
});

const dependencyErrorCounter = new client.Counter({
    name: 'service_a_dependency_errors_total',
    help: 'Total dependency errors from Service B',
    labelNames: ['type'], // timeout, connection, http_error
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

const sampleCpuPercent = createCpuSampler();

function updateResourceMetrics() {
    const cpuPercent = sampleCpuPercent();
    const memoryPercent = sampleMemoryPercent();

    cpuGauge.set({ service: 'service-a' }, Number(cpuPercent.toFixed(2)));

    // Only set memory gauge if we have a valid measurement (not NaN)
    if (Number.isFinite(memoryPercent)) {
        memoryGauge.set({ service: 'service-a' }, Number(memoryPercent.toFixed(2)));
    } else {
        // No memory limit set - don't report a misleading value
        // Could set to NaN but Prometheus gauges don't handle NaN well
        // Leaving the previous value is better than reporting 0%
    }
}

setInterval(updateResourceMetrics, 5000);
updateResourceMetrics();

// Simple HTTP client with timeout and retry
function callDependency(path, traceId) {
    const url = new URL(path, SERVICE_B_URL);
    const options = {
        hostname: url.hostname,
        port: url.port || 80,
        path: url.pathname + url.search,
        method: 'GET',
        headers: {
            'x-trace-id': traceId,
            'x-request-id': `${traceId}-${Date.now()}`,
        },
        timeout: DEPENDENCY_TIMEOUT_MS,
    };

    return new Promise((resolve, reject) => {
        const req = http.request(options, (res) => {
            let data = '';
            res.on('data', chunk => data += chunk);
            res.on('end', () => {
                if (res.statusCode >= 200 && res.statusCode < 300) {
                    try {
                        resolve(JSON.parse(data));
                    } catch {
                        resolve(data);
                    }
                } else {
                    reject(new Error(`HTTP ${res.statusCode}: ${data}`));
                }
            });
        });

        req.on('error', (err) => {
            reject(err);
        });

        req.on('timeout', () => {
            req.destroy();
            reject(new Error('TIMEOUT'));
        });

        req.end();
    });
}

// Call dependency with retries
async function callDependencyWithRetry(path, traceId) {
    let lastError;

    for (let attempt = 0; attempt <= DEPENDENCY_MAX_RETRIES; attempt++) {
        const startTime = Date.now();
        try {
            const result = await callDependency(path, traceId);
            const latencyMs = Date.now() - startTime;
            dependencyLatencyHistogram.observe(latencyMs);
            dependencyRequestCounter.inc({ status: 'success' });
            return { result, latencyMs, error: null };
        } catch (error) {
            lastError = error;
            const latencyMs = Date.now() - startTime;
            dependencyLatencyHistogram.observe(latencyMs);

            const isTimeout = error.message === 'TIMEOUT' || error.code === 'ETIMEDOUT';
            const isConnection = error.code === 'ECONNREFUSED' || error.code === 'ENOTFOUND' || error.code === 'ECONNRESET';

            if (isTimeout) {
                dependencyRequestCounter.inc({ status: 'timeout' });
                dependencyErrorCounter.inc({ type: 'timeout' });
            } else if (isConnection) {
                dependencyRequestCounter.inc({ status: 'error' });
                dependencyErrorCounter.inc({ type: 'connection' });
            } else {
                dependencyRequestCounter.inc({ status: 'error' });
                dependencyErrorCounter.inc({ type: 'http_error' });
            }

            // Don't retry on HTTP errors (4xx, 5xx) - only on timeout/connection
            const isHttpError = error.message.startsWith('HTTP ');
            if (isHttpError || attempt === DEPENDENCY_MAX_RETRIES) {
                break;
            }

            // Wait before retry
            await new Promise(r => setTimeout(r, DEPENDENCY_RETRY_DELAY_MS));
        }
    }

    return { result: null, latencyMs: null, error: lastError };
}

app.get('/api', async (req, res) => {
    requestCounter.inc();

    const traceId = req.headers['x-trace-id'] || `trace-${Date.now()}-${Math.random().toString(36).substr(2, 9)}`;
    const overallStart = Date.now();

    // Simulate local processing latency
    const localLatencyMs = Math.floor(Math.random() * 200) + 20;
    await new Promise((resolve) => setTimeout(resolve, localLatencyMs));

    // Call Service B dependency
    const { result: depResult, latencyMs: depLatency, error: depError } = await callDependencyWithRetry('/work', traceId);

    const totalLatencyMs = Date.now() - overallStart;
    latencyHistogram.observe(totalLatencyMs);
    latencyGauge.set(totalLatencyMs);

    // Simulate local failure
    const isLocalError = Math.random() < FAILURE_RATE;
    if (isLocalError) {
        errorCounter.inc();
        return res.status(500).json({
            service: 'service-a',
            ok: false,
            message: 'Simulated local failure',
            latencyMs: totalLatencyMs,
            traceId,
        });
    }

    // Propagate dependency error
    if (depError) {
        errorCounter.inc();
        return res.status(502).json({
            service: 'service-a',
            ok: false,
            message: 'Dependency failure',
            error: depError.message,
            dependencyLatencyMs: depLatency,
            totalLatencyMs,
            traceId,
        });
    }

    return res.json({
        service: 'service-a',
        ok: true,
        message: 'API response',
        localLatencyMs,
        dependencyLatencyMs: depLatency,
        totalLatencyMs,
        dependencyResult: depResult,
        traceId,
        timestamp: new Date().toISOString(),
    });
});

app.get('/health', (_req, res) => {
    res.json({ status: 'UP', service: 'service-a' });
});

app.get('/metrics', async (_req, res) => {
    res.set('Content-Type', register.contentType);
    res.end(await register.metrics());
});

app.listen(port, () => {
    console.log(`[service-a] listening on port ${port}`);
    console.log(`[service-a] dependency: ${SERVICE_B_URL}`);
    console.log(`[service-a] dependency timeout: ${DEPENDENCY_TIMEOUT_MS}ms, retries: ${DEPENDENCY_MAX_RETRIES}`);
});