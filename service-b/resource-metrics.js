// Container-aware CPU and memory sampling for the Prometheus gauges.
//
// Memory is measured against the container's cgroup limit rather than the
// host's total RAM. Inside Kubernetes, os.totalmem() reports the *node's*
// memory, so rss/host-total reads as a fraction of a percent for a healthy
// container and the memory signal carries almost no information. Measured
// against the cgroup limit, the same reading is a real measure of headroom
// and moves when the process actually grows.
//
// Note: this file is duplicated in service-a and service-b because each service
// is its own Docker build context. Keep the two copies in step.

const fs = require('fs');
const os = require('os');

const CGROUP_V2_LIMIT = '/sys/fs/cgroup/memory.max';
const CGROUP_V1_LIMIT = '/sys/fs/cgroup/memory/memory.limit_in_bytes';
// cgroup v1 reports "no limit" as a sentinel close to 2^63; anything absurdly
// large means the container is unbounded and the host total is the honest cap.
// Written as 2 ** 50, not 1 << 50: JS bitwise shifts truncate the count to five
// bits, so 1 << 50 is really 1 << 18 (256 KiB) and would reject every real limit.
const UNLIMITED_FLOOR = 2 ** 50;

function memoryLimitBytes() {
    for (const path of [CGROUP_V2_LIMIT, CGROUP_V1_LIMIT]) {
        try {
            const raw = fs.readFileSync(path, 'utf-8').trim();
            if (raw === 'max') {
                continue;
            }
            const value = Number(raw);
            if (Number.isFinite(value) && value > 0 && value < UNLIMITED_FLOOR) {
                return value;
            }
        } catch {
            // Not present on this platform or cgroup version; try the next.
        }
    }
    return os.totalmem();
}

const CGROUP_V2_CPU_MAX = '/sys/fs/cgroup/cpu.max';
const CGROUP_V1_CPU_QUOTA = '/sys/fs/cgroup/cpu/cpu.cfs_quota_us';
const CGROUP_V1_CPU_PERIOD = '/sys/fs/cgroup/cpu/cpu.cfs_period_us';

// CPU cores the container may use, from its cgroup quota. Falls back to one
// core when unbounded, which keeps the old "percent of one core" reading.
function cpuLimitCores() {
    try {
        const [quota, period] = fs.readFileSync(CGROUP_V2_CPU_MAX, 'utf-8').trim().split(/\s+/);
        if (quota !== 'max' && Number(quota) > 0 && Number(period) > 0) {
            return Number(quota) / Number(period);
        }
        return 1;
    } catch {
        // Not cgroup v2; try v1.
    }
    try {
        const quota = Number(fs.readFileSync(CGROUP_V1_CPU_QUOTA, 'utf-8').trim());
        const period = Number(fs.readFileSync(CGROUP_V1_CPU_PERIOD, 'utf-8').trim());
        if (quota > 0 && period > 0) {
            return quota / period;
        }
    } catch {
        // No CPU cgroup visible on this platform.
    }
    return 1;
}

// Percent of the container's CPU limit used, averaged over the interval since
// the previous sample. Measured against the limit, like memory, so 100 means
// the container is at its cap rather than at one full core.
function createCpuSampler() {
    const limitCores = cpuLimitCores();
    let lastUsage = process.cpuUsage();
    let lastAt = Date.now();

    return function sampleCpuPercent() {
        const now = Date.now();
        const elapsedMs = Math.max(now - lastAt, 1);
        const delta = process.cpuUsage(lastUsage);
        const usedMicros = delta.user + delta.system;

        lastUsage = process.cpuUsage();
        lastAt = now;

        return Math.min(100, (usedMicros / (elapsedMs * 1000 * limitCores)) * 100);
    };
}

function sampleMemoryPercent() {
    const rss = process.memoryUsage().rss;
    return Math.min(100, (rss / memoryLimitBytes()) * 100);
}

module.exports = { createCpuSampler, sampleMemoryPercent, memoryLimitBytes, cpuLimitCores };
