// safety-core.test.js — unit tests for the Safety Controller
// Run with: node --test
const test = require('node:test');
const assert = require('node:assert/strict');

const {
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
} = require('../safety-core');

test('loadSafetyLimits uses defaults when env is empty', () => {
    const limits = loadSafetyLimits({});
    assert.deepEqual(limits, DEFAULT_SAFETY_LIMITS);
});

test('loadSafetyLimits reads overrides from env', () => {
    const limits = loadSafetyLimits({ SAFETY_MAX_ERROR_RATE_PERCENT: '5', SAFETY_COOLDOWN_MS: '60000' });
    assert.equal(limits.maxErrorRatePercent, 5);
    assert.equal(limits.cooldownMs, 60000);
    // Others remain defaults
    assert.equal(limits.maxLatencyMs, DEFAULT_SAFETY_LIMITS.maxLatencyMs);
});

test('loadSafetyLimits rejects non-numeric values', () => {
    assert.throws(() => loadSafetyLimits({ SAFETY_MAX_ERROR_RATE_PERCENT: 'abc' }), /Invalid safety limit/);
    assert.throws(() => loadSafetyLimits({ SAFETY_MAX_ERROR_RATE_PERCENT: '-1' }), /Invalid safety limit/);
});

test('validateMetricValue accepts valid numbers', () => {
    assert.deepEqual(validateMetricValue('test', 10), { valid: true });
    assert.deepEqual(validateMetricValue('test', 0), { valid: true });
    assert.deepEqual(validateMetricValue('test', 99.9), { valid: true });
});

test('validateMetricValue rejects null, undefined, NaN, infinity, negative', () => {
    assert.deepEqual(validateMetricValue('test', null), { valid: false, reason: BLOCK_REASONS.METRICS_INCOMPLETE });
    assert.deepEqual(validateMetricValue('test', undefined), { valid: false, reason: BLOCK_REASONS.METRICS_INCOMPLETE });
    assert.deepEqual(validateMetricValue('test', NaN), { valid: false, reason: BLOCK_REASONS.METRICS_INVALID });
    assert.deepEqual(validateMetricValue('test', Infinity), { valid: false, reason: BLOCK_REASONS.METRICS_INVALID });
    assert.deepEqual(validateMetricValue('test', -1), { valid: false, reason: BLOCK_REASONS.METRICS_INVALID });
});

test('checkMetricValidity passes for all valid metrics', () => {
    const raw = { latencyMs: 100, errorRatePercent: 1, cpuPercent: 10, memoryPercent: 20 };
    assert.deepEqual(checkMetricValidity(raw), { ok: true });
});

test('checkMetricValidity fails for any invalid metric', () => {
    const raw = { latencyMs: 100, errorRatePercent: NaN, cpuPercent: 10, memoryPercent: 20 };
    const result = checkMetricValidity(raw);
    assert.equal(result.ok, false);
    assert.equal(result.reason, BLOCK_REASONS.METRICS_INVALID);
    assert.equal(result.metric, 'errorRatePercent');
});

test('checkMetricFreshness passes for recent timestamps', () => {
    const raw = { latencyMs: 100, errorRatePercent: 1, cpuPercent: 10, memoryPercent: 20 };
    const now = Date.now();
    const timestamps = {
        latencyMs: now - 1000,
        errorRatePercent: now - 2000,
        cpuPercent: now - 500,
        memoryPercent: now - 100,
    };
    const limits = { maxMetricAgeMs: 30000 };
    assert.deepEqual(checkMetricFreshness(raw, timestamps, limits), { ok: true });
});

test('checkMetricFreshness fails for stale timestamps', () => {
    const raw = { latencyMs: 100, errorRatePercent: 1, cpuPercent: 10, memoryPercent: 20 };
    const now = Date.now();
    const timestamps = {
        latencyMs: now - 1000,
        errorRatePercent: now - 2000,
        cpuPercent: now - 500,
        memoryPercent: now - 40000, // 40s old
    };
    const limits = { maxMetricAgeMs: 30000 };
    const result = checkMetricFreshness(raw, timestamps, limits);
    assert.equal(result.ok, false);
    assert.equal(result.reason, BLOCK_REASONS.METRICS_STALE);
    assert.equal(result.metric, 'memoryPercent');
});

test('checkMetricFreshness fails for missing timestamp', () => {
    const raw = { latencyMs: 100, errorRatePercent: 1, cpuPercent: 10, memoryPercent: 20 };
    const timestamps = { latencyMs: Date.now() };
    const limits = { maxMetricAgeMs: 30000 };
    const result = checkMetricFreshness(raw, timestamps, limits);
    assert.equal(result.ok, false);
    assert.equal(result.reason, BLOCK_REASONS.METRICS_STALE);
});

test('checkZeroTraffic detects zero latency and error rate', () => {
    const raw = { latencyMs: 0, errorRatePercent: 0, cpuPercent: 10, memoryPercent: 20 };
    assert.deepEqual(checkZeroTraffic(raw), { ok: false, reason: BLOCK_REASONS.ZERO_TRAFFIC });
});

test('checkZeroTraffic passes when latency > 0', () => {
    const raw = { latencyMs: 100, errorRatePercent: 0, cpuPercent: 10, memoryPercent: 20 };
    assert.deepEqual(checkZeroTraffic(raw), { ok: true });
});

test('checkIndividualLimits passes when all metrics within limits', () => {
    const raw = { latencyMs: 100, errorRatePercent: 1, cpuPercent: 10, memoryPercent: 20 };
    const limits = { maxErrorRatePercent: 10, maxLatencyMs: 2000, maxCpuPercent: 90, maxMemoryPercent: 90 };
    assert.deepEqual(checkIndividualLimits(raw, limits), { ok: true });
});

test('checkIndividualLimits blocks on error rate exceeded', () => {
    const raw = { latencyMs: 100, errorRatePercent: 15, cpuPercent: 10, memoryPercent: 20 };
    const limits = { maxErrorRatePercent: 10, maxLatencyMs: 2000, maxCpuPercent: 90, maxMemoryPercent: 90 };
    const result = checkIndividualLimits(raw, limits);
    assert.equal(result.ok, false);
    assert.ok(result.reasons.some(v => v.reason === BLOCK_REASONS.ERROR_RATE_EXCEEDED));
    const v = result.reasons.find(r => r.reason === BLOCK_REASONS.ERROR_RATE_EXCEEDED);
    assert.equal(v.value, 15);
    assert.equal(v.limit, 10);
});

test('checkIndividualLimits blocks on latency exceeded', () => {
    const raw = { latencyMs: 3000, errorRatePercent: 1, cpuPercent: 10, memoryPercent: 20 };
    const limits = { maxErrorRatePercent: 10, maxLatencyMs: 2000, maxCpuPercent: 90, maxMemoryPercent: 90 };
    const result = checkIndividualLimits(raw, limits);
    assert.equal(result.ok, false);
    assert.ok(result.reasons.some(v => v.reason === BLOCK_REASONS.LATENCY_EXCEEDED));
});

test('checkIndividualLimits blocks on CPU exceeded', () => {
    const raw = { latencyMs: 100, errorRatePercent: 1, cpuPercent: 95, memoryPercent: 20 };
    const limits = { maxErrorRatePercent: 10, maxLatencyMs: 2000, maxCpuPercent: 90, maxMemoryPercent: 90 };
    const result = checkIndividualLimits(raw, limits);
    assert.equal(result.ok, false);
    assert.ok(result.reasons.some(v => v.reason === BLOCK_REASONS.CPU_EXCEEDED));
});

test('checkIndividualLimits blocks on memory exceeded', () => {
    const raw = { latencyMs: 100, errorRatePercent: 1, cpuPercent: 10, memoryPercent: 95 };
    const limits = { maxErrorRatePercent: 10, maxLatencyMs: 2000, maxCpuPercent: 90, maxMemoryPercent: 90 };
    const result = checkIndividualLimits(raw, limits);
    assert.equal(result.ok, false);
    assert.ok(result.reasons.some(v => v.reason === BLOCK_REASONS.MEMORY_EXCEEDED));
});

test('checkReplicaHealth passes with sufficient ready replicas', () => {
    const status = { ready: 2, total: 2, pods: [{ name: 'pod-1', ready: true, deletionTimestamp: null }] };
    const limits = { minReplicasReady: 2 };
    assert.deepEqual(checkReplicaHealth(status, limits), { ok: true });
});

test('checkReplicaHealth fails with insufficient ready replicas', () => {
    const status = { ready: 1, total: 2, pods: [] };
    const limits = { minReplicasReady: 2 };
    const result = checkReplicaHealth(status, limits);
    assert.equal(result.ok, false);
    assert.equal(result.reason, BLOCK_REASONS.INSUFFICIENT_REPLICAS);
    assert.equal(result.ready, 1);
    assert.equal(result.required, 2);
});

test('checkReplicaHealth fails when pods are terminating', () => {
    const status = { ready: 2, total: 2, pods: [{ name: 'pod-1', ready: true, deletionTimestamp: '2024-01-01T00:00:00Z' }] };
    const limits = { minReplicasReady: 2 };
    const result = checkReplicaHealth(status, limits);
    assert.equal(result.ok, false);
    assert.equal(result.reason, BLOCK_REASONS.REPLICAS_NOT_READY);
});

test('checkExperimentBudget passes within limits', () => {
    const state = { activeCount: 0, recentExperiments: [{ startTime: Date.now() - 7200000 }] }; // 2h ago
    const limits = { maxConcurrentExperiments: 1, experimentBudgetPerHour: 10 };
    assert.deepEqual(checkExperimentBudget(state, limits), { ok: true });
});

test('checkExperimentBudget blocks when experiment in progress', () => {
    const state = { activeCount: 1, recentExperiments: [] };
    const limits = { maxConcurrentExperiments: 1, experimentBudgetPerHour: 10 };
    const result = checkExperimentBudget(state, limits);
    assert.equal(result.ok, false);
    assert.equal(result.reason, BLOCK_REASONS.EXPERIMENT_IN_PROGRESS);
});

test('checkExperimentBudget blocks when hourly budget exhausted', () => {
    const now = Date.now();
    const state = {
        activeCount: 0,
        recentExperiments: [
            { startTime: now - 1000 }, { startTime: now - 2000 }, { startTime: now - 3000 },
            { startTime: now - 4000 }, { startTime: now - 5000 }, { startTime: now - 6000 },
            { startTime: now - 7000 }, { startTime: now - 8000 }, { startTime: now - 9000 },
            { startTime: now - 10000 }, // 10 in last hour
        ],
    };
    const limits = { maxConcurrentExperiments: 1, experimentBudgetPerHour: 10 };
    const result = checkExperimentBudget(state, limits);
    assert.equal(result.ok, false);
    assert.equal(result.reason, BLOCK_REASONS.EXPERIMENT_BUDGET_EXHAUSTED);
});

test('checkCooldown passes when cooldown expired', () => {
    const lastChaosAt = Date.now() - 100000; // 100s ago
    const limits = { cooldownMs: 90000 };
    assert.deepEqual(checkCooldown(lastChaosAt, limits), { ok: true });
});

test('checkCooldown blocks when cooldown active', () => {
    const lastChaosAt = Date.now() - 10000; // 10s ago
    const limits = { cooldownMs: 90000 };
    const result = checkCooldown(lastChaosAt, limits);
    assert.equal(result.ok, false);
    assert.equal(result.reason, BLOCK_REASONS.COOLDOWN_ACTIVE);
    assert.ok(result.remainingMs > 0);
});

test('checkRecovery passes when no previous experiment or recovered', () => {
    assert.deepEqual(checkRecovery(null), { ok: true });
    assert.deepEqual(checkRecovery({ recoveryConfirmed: true }), { ok: true });
});

test('checkRecovery blocks when previous experiment not recovered', () => {
    const result = checkRecovery({ recoveryConfirmed: false });
    assert.equal(result.ok, false);
    assert.equal(result.reason, BLOCK_REASONS.PREVIOUS_EXPERIMENT_NOT_RECOVERED);
});

test('checkTargetAuthorization passes when no restriction', () => {
    assert.deepEqual(checkTargetAuthorization('app=service-a', []), { ok: true });
    assert.deepEqual(checkTargetAuthorization('app=service-a', null), { ok: true });
});

test('checkTargetAuthorization passes when selector allowed', () => {
    assert.deepEqual(checkTargetAuthorization('app=service-a', ['app=service-a', 'app=service-b']), { ok: true });
});

test('checkTargetAuthorization blocks when selector not allowed', () => {
    const result = checkTargetAuthorization('app=service-c', ['app=service-a']);
    assert.equal(result.ok, false);
    assert.equal(result.reason, BLOCK_REASONS.TARGET_NOT_AUTHORIZED);
    assert.equal(result.selector, 'app=service-c');
});

test('checkNamespaceAuthorization works similarly', () => {
    assert.deepEqual(checkNamespaceAuthorization('default', ['default', 'prod']), { ok: true });
    const result = checkNamespaceAuthorization('staging', ['default']);
    assert.equal(result.ok, false);
    assert.equal(result.reason, BLOCK_REASONS.NAMESPACE_NOT_AUTHORIZED);
});

test('checkWorkloadTypeAllowed works similarly', () => {
    assert.deepEqual(checkWorkloadTypeAllowed('deployment', ['deployment', 'statefulset']), { ok: true });
    const result = checkWorkloadTypeAllowed('daemonset', ['deployment']);
    assert.equal(result.ok, false);
    assert.equal(result.reason, BLOCK_REASONS.WORKLOAD_TYPE_NOT_ALLOWED);
});

test('evaluateSafety allows when all checks pass', () => {
    const input = {
        rawMetrics: { latencyMs: 100, errorRatePercent: 1, cpuPercent: 10, memoryPercent: 20 },
        metricTimestamps: {
            latencyMs: Date.now(),
            errorRatePercent: Date.now(),
            cpuPercent: Date.now(),
            memoryPercent: Date.now(),
        },
        replicaStatus: { ready: 2, total: 2, pods: [] },
        experimentState: { activeCount: 0, recentExperiments: [] },
        lastChaosAt: 0,
        targetSelector: 'app=service-a',
        namespace: 'default',
        workloadType: 'deployment',
        previousExperiment: { recoveryConfirmed: true },
        limits: DEFAULT_SAFETY_LIMITS,
        allowedSelectors: ['app=service-a'],
        allowedNamespaces: ['default'],
        allowedWorkloadTypes: ['deployment'],
        executionMode: 'dry-run',
        demoMode: false,
    };
    const result = evaluateSafety(input);
    assert.equal(result.allowed, true);
    assert.equal(result.reasons.length, 0);
});

test('evaluateSafety blocks on high error rate even if RRS would be SAFE (P0-01 fix)', () => {
    // 100% error rate, but low latency/cpu/memory -> RRS would be 35 (SAFE)
    // But safety controller blocks because error rate > 10%
    const input = {
        rawMetrics: { latencyMs: 10, errorRatePercent: 100, cpuPercent: 5, memoryPercent: 10 },
        metricTimestamps: {
            latencyMs: Date.now(),
            errorRatePercent: Date.now(),
            cpuPercent: Date.now(),
            memoryPercent: Date.now(),
        },
        replicaStatus: { ready: 2, total: 2, pods: [] },
        experimentState: { activeCount: 0, recentExperiments: [] },
        lastChaosAt: 0,
        targetSelector: 'app=service-a',
        namespace: 'default',
        workloadType: 'deployment',
        previousExperiment: { recoveryConfirmed: true },
        limits: DEFAULT_SAFETY_LIMITS,
        allowedSelectors: ['app=service-a'],
        allowedNamespaces: ['default'],
        allowedWorkloadTypes: ['deployment'],
        executionMode: 'dry-run',
        demoMode: false,
    };
    const result = evaluateSafety(input);
    assert.equal(result.allowed, false);
    assert.ok(result.reasons.includes(BLOCK_REASONS.ERROR_RATE_EXCEEDED));
});

test('evaluateSafety blocks on stale metrics', () => {
    const input = {
        rawMetrics: { latencyMs: 100, errorRatePercent: 1, cpuPercent: 10, memoryPercent: 20 },
        metricTimestamps: {
            latencyMs: Date.now() - 40000, // stale
            errorRatePercent: Date.now(),
            cpuPercent: Date.now(),
            memoryPercent: Date.now(),
        },
        replicaStatus: { ready: 2, total: 2, pods: [] },
        experimentState: { activeCount: 0, recentExperiments: [] },
        lastChaosAt: 0,
        targetSelector: 'app=service-a',
        namespace: 'default',
        workloadType: 'deployment',
        previousExperiment: { recoveryConfirmed: true },
        limits: DEFAULT_SAFETY_LIMITS,
        allowedSelectors: ['app=service-a'],
        allowedNamespaces: ['default'],
        allowedWorkloadTypes: ['deployment'],
        executionMode: 'dry-run',
        demoMode: false,
    };
    const result = evaluateSafety(input);
    assert.equal(result.allowed, false);
    assert.ok(result.reasons.includes(BLOCK_REASONS.METRICS_STALE));
});

test('evaluateSafety blocks in demo mode with live execution', () => {
    const input = {
        rawMetrics: { latencyMs: 100, errorRatePercent: 1, cpuPercent: 10, memoryPercent: 20 },
        metricTimestamps: {
            latencyMs: Date.now(),
            errorRatePercent: Date.now(),
            cpuPercent: Date.now(),
            memoryPercent: Date.now(),
        },
        replicaStatus: { ready: 2, total: 2, pods: [] },
        experimentState: { activeCount: 0, recentExperiments: [] },
        lastChaosAt: 0,
        targetSelector: 'app=service-a',
        namespace: 'default',
        workloadType: 'deployment',
        previousExperiment: { recoveryConfirmed: true },
        limits: DEFAULT_SAFETY_LIMITS,
        allowedSelectors: ['app=service-a'],
        allowedNamespaces: ['default'],
        allowedWorkloadTypes: ['deployment'],
        executionMode: 'live',
        demoMode: true,
    };
    const result = evaluateSafety(input);
    assert.equal(result.allowed, false);
    assert.ok(result.reasons.includes(BLOCK_REASONS.DEMO_MODE_LIVE_BLOCKED));
});

test('evaluateSafety allows in demo mode with dry-run execution', () => {
    const input = {
        rawMetrics: { latencyMs: 100, errorRatePercent: 1, cpuPercent: 10, memoryPercent: 20 },
        metricTimestamps: {
            latencyMs: Date.now(),
            errorRatePercent: Date.now(),
            cpuPercent: Date.now(),
            memoryPercent: Date.now(),
        },
        replicaStatus: { ready: 2, total: 2, pods: [] },
        experimentState: { activeCount: 0, recentExperiments: [] },
        lastChaosAt: 0,
        targetSelector: 'app=service-a',
        namespace: 'default',
        workloadType: 'deployment',
        previousExperiment: { recoveryConfirmed: true },
        limits: DEFAULT_SAFETY_LIMITS,
        allowedSelectors: ['app=service-a'],
        allowedNamespaces: ['default'],
        allowedWorkloadTypes: ['deployment'],
        executionMode: 'dry-run',
        demoMode: true,
    };
    const result = evaluateSafety(input);
    assert.equal(result.allowed, true);
});

test('evaluateSafety returns multiple reasons when multiple checks fail', () => {
    const input = {
        rawMetrics: { latencyMs: 3000, errorRatePercent: 100, cpuPercent: 95, memoryPercent: 95 },
        metricTimestamps: {
            latencyMs: Date.now() - 40000,
            errorRatePercent: Date.now() - 40000,
            cpuPercent: Date.now() - 40000,
            memoryPercent: Date.now() - 40000,
        },
        replicaStatus: { ready: 1, total: 2, pods: [] },
        experimentState: { activeCount: 1, recentExperiments: [] },
        lastChaosAt: Date.now() - 10000,
        targetSelector: 'app=service-x',
        namespace: 'staging',
        workloadType: 'daemonset',
        previousExperiment: { recoveryConfirmed: false },
        limits: DEFAULT_SAFETY_LIMITS,
        allowedSelectors: ['app=service-a'],
        allowedNamespaces: ['default'],
        allowedWorkloadTypes: ['deployment'],
        executionMode: 'live',
        demoMode: true,
    };
    const result = evaluateSafety(input);
    assert.equal(result.allowed, false);
    // Should have multiple reasons
    assert.ok(result.reasons.length >= 5);
    assert.ok(result.reasons.includes(BLOCK_REASONS.ERROR_RATE_EXCEEDED));
    assert.ok(result.reasons.includes(BLOCK_REASONS.LATENCY_EXCEEDED));
    assert.ok(result.reasons.includes(BLOCK_REASONS.CPU_EXCEEDED));
    assert.ok(result.reasons.includes(BLOCK_REASONS.MEMORY_EXCEEDED));
    assert.ok(result.reasons.includes(BLOCK_REASONS.METRICS_STALE));
    assert.ok(result.reasons.includes(BLOCK_REASONS.INSUFFICIENT_REPLICAS));
    assert.ok(result.reasons.includes(BLOCK_REASONS.EXPERIMENT_IN_PROGRESS));
    assert.ok(result.reasons.includes(BLOCK_REASONS.COOLDOWN_ACTIVE));
    assert.ok(result.reasons.includes(BLOCK_REASONS.PREVIOUS_EXPERIMENT_NOT_RECOVERED));
    assert.ok(result.reasons.includes(BLOCK_REASONS.TARGET_NOT_AUTHORIZED));
    assert.ok(result.reasons.includes(BLOCK_REASONS.NAMESPACE_NOT_AUTHORIZED));
    assert.ok(result.reasons.includes(BLOCK_REASONS.WORKLOAD_TYPE_NOT_ALLOWED));
    assert.ok(result.reasons.includes(BLOCK_REASONS.DEMO_MODE_LIVE_BLOCKED));
});