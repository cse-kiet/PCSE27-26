// metrics.js
// Prometheus text exposition for the gate itself, so the controller's own
// behaviour can be graphed rather than only read from /decision.
//
// Hand-rolled rather than using prom-client: the surface is a handful of gauges
// and counters, and the risk engine is the one component whose dependency
// footprint should stay minimal — it is the process holding pod-delete
// permission, and every dependency it does not take is one that cannot be used
// against the cluster. The output is the standard text exposition format, so
// Prometheus scrapes it like any other target.

// Encoded as numbers so a Grafana panel can colour thresholds directly.
const STATE_CODES = { SAFE: 0, MODERATE: 1, CRITICAL: 2, UNKNOWN: 3 };

function createMetrics() {
    return {
        cycles: 0,
        lastRrs: null,
        lastState: 'UNKNOWN',
        decisions: { allow: 0, block: 0 },
        actions: { deleted: 0, cooldown_skip: 0, blocked: 0, failed: 0 },
        observation: { latencyMs: null, errorRatePercent: null, cpuPercent: null, memoryPercent: null },
    };
}

function classifyAction(chaosAction) {
    if (!chaosAction) return null;
    if (chaosAction.startsWith('DELETED_POD')) return 'deleted';
    if (chaosAction.startsWith('EVICTED_POD')) return 'deleted';
    if (chaosAction.startsWith('DRY_RUN_WOULD_DELETE')) return 'deleted';
    if (chaosAction === 'SKIPPED_COOLDOWN') return 'cooldown_skip';
    if (chaosAction === 'SKIPPED' || chaosAction === 'BLOCKED_OBSERVABILITY_LOSS') return 'blocked';
    if (chaosAction.startsWith('BLOCKED_')) return 'blocked';
    if (chaosAction === 'FAILED') return 'failed';
    return null;
}

function record(metrics, decision) {
    metrics.cycles += 1;
    metrics.lastRrs = decision.rrs;
    metrics.lastState = decision.systemState;

    if (decision.decision === 'ALLOW_CHAOS') metrics.decisions.allow += 1;
    else metrics.decisions.block += 1;

    const action = classifyAction(decision.chaosAction);
    if (action) metrics.actions[action] += 1;

    // A fail-closed cycle reports null metrics; keep the previous observation
    // rather than overwriting it with NaN, which would erase the last known
    // values from the dashboard exactly when observability was lost.
    if (decision.rawMetrics) {
        for (const key of Object.keys(metrics.observation)) {
            const value = decision.rawMetrics[key];
            if (Number.isFinite(value)) metrics.observation[key] = value;
        }
    }
}

function number(value) {
    return Number.isFinite(value) ? String(value) : 'NaN';
}

function render(metrics) {
    const lines = [];
    const gauge = (name, help, value) => {
        lines.push(`# HELP ${name} ${help}`, `# TYPE ${name} gauge`, `${name} ${number(value)}`);
    };

    gauge('risk_engine_rrs', 'Resilience Risk Score of the last cycle', metrics.lastRrs);
    gauge('risk_engine_system_state',
        'Classified state of the last cycle (0=SAFE 1=MODERATE 2=CRITICAL 3=UNKNOWN)',
        STATE_CODES[metrics.lastState] ?? STATE_CODES.UNKNOWN);

    lines.push('# HELP risk_engine_cycles_total Control cycles completed',
        '# TYPE risk_engine_cycles_total counter',
        `risk_engine_cycles_total ${metrics.cycles}`);

    lines.push('# HELP risk_engine_decisions_total Decisions by verdict',
        '# TYPE risk_engine_decisions_total counter');
    for (const [verdict, count] of Object.entries(metrics.decisions)) {
        lines.push(`risk_engine_decisions_total{decision="${verdict}"} ${count}`);
    }

    lines.push('# HELP risk_engine_chaos_actions_total Chaos outcomes per cycle',
        '# TYPE risk_engine_chaos_actions_total counter');
    for (const [action, count] of Object.entries(metrics.actions)) {
        lines.push(`risk_engine_chaos_actions_total{action="${action}"} ${count}`);
    }

    lines.push('# HELP risk_engine_observation Raw metric seen on the last cycle',
        '# TYPE risk_engine_observation gauge');
    for (const [metric, value] of Object.entries(metrics.observation)) {
        lines.push(`risk_engine_observation{metric="${metric}"} ${number(value)}`);
    }

    return `${lines.join('\n')}\n`;
}

module.exports = { createMetrics, record, render, classifyAction, STATE_CODES };
