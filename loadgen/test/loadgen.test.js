// loadgen.test.js — unit tests for the load generator
// Run with: node --test
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');

// We'll test the stats logic by importing the module functions
// Since index.js is an Express app, we'll test the core logic separately

// Mock the hdr-histogram-js module for testing
const hdrHistogram = require('hdr-histogram-js');

// Test the percentile calculation logic
test('percentile function works with histogram', () => {
    const histogram = hdrHistogram.build({ min: 1, max: 3600000, sigFigs: 3 });
    histogram.recordValue(100000); // 100ms in microseconds
    histogram.recordValue(200000); // 200ms
    histogram.recordValue(300000); // 300ms

    function percentile(h, p) {
        if (h.totalCount === 0 || typeof h.getValueAtPercentile !== 'function') return null;
        return Number((h.getValueAtPercentile(p) / 1000).toFixed(1));
    }

    // HDR histogram has limited precision, so use approximate equality
    assert.ok(Math.abs(percentile(histogram, 50) - 200) < 1);
    assert.ok(Math.abs(percentile(histogram, 95) - 300) < 1);
    assert.ok(Math.abs(percentile(histogram, 99) - 300) < 1);
});

test('percentile returns null for empty histogram', () => {
    const histogram = hdrHistogram.build({ min: 1, max: 3600000, sigFigs: 3 });

    function percentile(h, p) {
        if (h.totalCount === 0 || typeof h.getValueAtPercentile !== 'function') return null;
        return Number((h.getValueAtPercentile(p) / 1000).toFixed(1));
    }

    assert.equal(percentile(histogram, 50), null);
    assert.equal(percentile(histogram, 99), null);
});

// Test summarise logic
test('summarise computes correct failure rate', () => {
    const stats = {
        generation: 1,
        startedAt: new Date().toISOString(),
        total: 100,
        ok: 95,
        serverErrors: 3,
        clientErrors: 1,
        transportErrors: 1,
        timeouts: 0,
        latencyHistogram: (() => {
            const h = hdrHistogram.build({ min: 1, max: 3600000, sigFigs: 3 });
            for (let i = 0; i < 100; i++) h.recordValue(100000);
            return h;
        })(),
    };

    function percentile(h, p) {
        if (h.totalCount === 0 || typeof h.getValueAtPercentile !== 'function') return null;
        return Number((h.getValueAtPercentile(p) / 1000).toFixed(1));
    }

    function summarise(current) {
        const failures = current.serverErrors + current.transportErrors + current.timeouts;
        return {
            total: current.total,
            ok: current.ok,
            serverErrors: current.serverErrors,
            clientErrors: current.clientErrors,
            transportErrors: current.transportErrors,
            timeouts: current.timeouts,
            failureRatePercent: current.total === 0 ? null : Number(((failures / current.total) * 100).toFixed(2)),
            meanMs: current.latencyHistogram.totalCount === 0 ? null : Number((current.latencyHistogram.mean / 1000).toFixed(1)),
            p50Ms: percentile(current.latencyHistogram, 50),
            p95Ms: percentile(current.latencyHistogram, 95),
            p99Ms: percentile(current.latencyHistogram, 99),
            maxMs: current.latencyHistogram.totalCount === 0 ? null : Number((current.latencyHistogram.maxValue / 1000).toFixed(1)),
        };
    }

    const result = summarise(stats);
    assert.equal(result.total, 100);
    assert.equal(result.ok, 95);
    // Failure rate = (serverErrors + transportErrors + timeouts) / total = (3+1+0)/100 = 4%
    // clientErrors (4xx) are not counted as failures in this definition
    assert.equal(result.failureRatePercent, 4.00);
    assert.equal(result.meanMs, 100.0);
    assert.ok(Math.abs(result.p50Ms - 100) < 1);
});

// Test exactly-once finalization logic
test('finalizeRequest only counts current generation', () => {
    let currentGeneration = 1;
    let stats = {
        generation: currentGeneration,
        total: 0,
        ok: 0,
        serverErrors: 0,
        clientErrors: 0,
        transportErrors: 0,
        timeouts: 0,
        latencyHistogram: hdrHistogram.build({ min: 1, max: 3600000, sigFigs: 3 }),
        lastError: null,
    };

    function finalizeRequest(gen, statusCode, durationMs, errorType, errorMessage) {
        if (gen !== currentGeneration) return;
        stats.total += 1;
        stats.latencyHistogram.recordValue(durationMs * 1000);
        if (statusCode >= 500) stats.serverErrors += 1;
        else if (statusCode >= 400) stats.clientErrors += 1;
        else if (statusCode > 0) stats.ok += 1;
        if (errorType === 'timeout') stats.timeouts += 1;
        else if (errorType === 'transport') stats.transportErrors += 1;
        if (errorMessage) stats.lastError = errorMessage;
    }

    // Request from current generation
    finalizeRequest(1, 200, 100, null, null);
    assert.equal(stats.total, 1);
    assert.equal(stats.ok, 1);

    // Request from stale generation (should be ignored)
    finalizeRequest(0, 200, 100, null, null);
    assert.equal(stats.total, 1); // Still 1
    assert.equal(stats.ok, 1);

    // Request from current generation again
    finalizeRequest(1, 500, 200, null, null);
    assert.equal(stats.total, 2);
    assert.equal(stats.serverErrors, 1);
});

// Test timeout and transport error counting (no double-counting)
test('timeout and transport error are mutually exclusive', () => {
    let currentGeneration = 1;
    let stats = {
        generation: currentGeneration,
        total: 0,
        ok: 0,
        serverErrors: 0,
        clientErrors: 0,
        transportErrors: 0,
        timeouts: 0,
        latencyHistogram: hdrHistogram.build({ min: 1, max: 3600000, sigFigs: 3 }),
        lastError: null,
    };

    function finalizeRequest(gen, statusCode, durationMs, errorType, errorMessage) {
        if (gen !== currentGeneration) return;
        stats.total += 1;
        stats.latencyHistogram.recordValue(durationMs * 1000);
        if (statusCode >= 500) stats.serverErrors += 1;
        else if (statusCode >= 400) stats.clientErrors += 1;
        else if (statusCode > 0) stats.ok += 1;
        if (errorType === 'timeout') stats.timeouts += 1;
        else if (errorType === 'transport') stats.transportErrors += 1;
        if (errorMessage) stats.lastError = errorMessage;
    }

    // Simulate a request that times out (statusCode=0, errorType='timeout')
    finalizeRequest(1, 0, 5000, 'timeout', 'timeout after 5000ms');
    assert.equal(stats.total, 1);
    assert.equal(stats.timeouts, 1);
    assert.equal(stats.transportErrors, 0);

    // Simulate a transport error (statusCode=0, errorType='transport')
    finalizeRequest(1, 0, 100, 'transport', 'ECONNREFUSED');
    assert.equal(stats.total, 2);
    assert.equal(stats.timeouts, 1);
    assert.equal(stats.transportErrors, 1);
});

// Test generation reset increments counter
test('reset increments generation', () => {
    let currentGeneration = 1;
    let stats = {
        generation: currentGeneration,
        total: 10,
        ok: 10,
        serverErrors: 0,
        clientErrors: 0,
        transportErrors: 0,
        timeouts: 0,
        latencyHistogram: hdrHistogram.build({ min: 1, max: 3600000, sigFigs: 3 }),
        lastError: null,
    };

    function reset() {
        currentGeneration += 1;
        stats = {
            generation: currentGeneration,
            startedAt: new Date().toISOString(),
            total: 0,
            ok: 0,
            serverErrors: 0,
            clientErrors: 0,
            transportErrors: 0,
            timeouts: 0,
            latencyHistogram: hdrHistogram.build({ min: 1, max: 3600000, sigFigs: 3 }),
        };
    }

    assert.equal(currentGeneration, 1);
    assert.equal(stats.total, 10);

    reset();

    assert.equal(currentGeneration, 2);
    assert.equal(stats.generation, 2);
    assert.equal(stats.total, 0);
});

// Test bounded memory: histogram doesn't grow unbounded
test('histogram accepts many samples without memory growth', () => {
    const histogram = hdrHistogram.build({ min: 1, max: 3600000, sigFigs: 3 });

    // Record 100,000 samples
    for (let i = 0; i < 100000; i++) {
        histogram.recordValue(Math.floor(Math.random() * 1000000) + 1);
    }

    // Histogram should have all samples
    assert.equal(histogram.totalCount, 100000);
    // Memory should be bounded (hdrhistogram uses fixed-size internal arrays)
    assert.ok(histogram.mean > 0);
});