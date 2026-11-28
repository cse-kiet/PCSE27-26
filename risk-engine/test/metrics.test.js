// metrics.test.js — unit tests for the gate's own Prometheus exposition.
const test = require('node:test');
const assert = require('node:assert/strict');

const { createMetrics, record, render, classifyAction } = require('../metrics');

test('classifyAction maps every chaos outcome onto a counter', () => {
    assert.equal(classifyAction('DELETED_POD:service-a-abc'), 'deleted');
    assert.equal(classifyAction('SKIPPED_COOLDOWN'), 'cooldown_skip');
    assert.equal(classifyAction('SKIPPED'), 'blocked');
    assert.equal(classifyAction('BLOCKED_OBSERVABILITY_LOSS'), 'blocked');
    assert.equal(classifyAction('BLOCKED_NO_TRAFFIC'), 'blocked');
    assert.equal(classifyAction('SKIPPED_INSUFFICIENT_REPLICAS'), 'blocked');
    assert.equal(classifyAction('FAILED'), 'failed');
});

test('a no-traffic cycle counts as blocked and keeps the observed request rate', () => {
    const metrics = createMetrics();
    record(metrics, {
        rrs: null,
        systemState: 'UNKNOWN',
        decision: 'BLOCK_CHAOS',
        chaosAction: 'BLOCKED_NO_TRAFFIC',
        rawMetrics: { latencyMs: 0, errorRatePercent: 0, cpuPercent: 1, memoryPercent: 20, requestRps: 0 },
    });

    assert.equal(metrics.actions.blocked, 1);
    assert.match(render(metrics), /risk_engine_observation\{metric="requestRps"\} 0/);
});
