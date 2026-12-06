// Container-aware CPU and memory sampling for the Prometheus gauges.
//
// Memory is measured against the container's cgroup limit rather than the
// host's total RAM. Inside Kubernetes, os.totalmem() reports the *node's*
// memory, so rss/host-total reads as a fraction of a percent for a healthy
// container and the memory signal carries almost no information. Measured
// against the cgroup limit, the same reading is a real measure of headroom
// and moves when the process actually grows.
//
// CPU is measured against the container's cgroup CPU quota (cfs_quota_us /
// cfs_period_us for v1, cpu.max for v2). This gives the percentage of
// allocated CPU time used, not percentage of a single core.
//
// Note: this file is duplicated in service-a and service-b because each service
// is its own Docker build context. Keep the two copies in step.

const fs = require('fs');
const os = require('os');

const CGROUP_V2_CPU_MAX = '/sys/fs/cgroup/cpu.max';
const CGROUP_V1_CPU_QUOTA = '/sys/fs/cgroup/cpu/cpu.cfs_quota_us';
const CGROUP_V1_CPU_PERIOD = '/sys/fs/cgroup/cpu/cpu.cfs_period_us';

const CGROUP_V2_MEMORY_MAX = '/sys/fs/cgroup/memory.max';
const CGROUP_V1_MEMORY_LIMIT = '/sys/fs/cgroup/memory/memory.limit_in_bytes';

// cgroup v1 reports "no limit" as a sentinel close to 2^63; anything absurdly
// large means the container is unbounded and the host total is the honest cap.
// Written as 2 ** 50, not 1 << 50: JS bitwise shifts truncate the count to five
// bits, so 1 << 50 is really 1 << 18 (256 KiB) and would reject every real limit.
const UNLIMITED_FLOOR = 2 ** 50;

let cachedCpuQuota = null;
let cachedMemoryLimit = null;

function readCpuQuota() {
    if (cachedCpuQuota !== null) return cachedCpuQuota;

    // cgroup v2: cpu.max contains "quota period" (e.g., "50000 100000" or "max 100000")
    try {
        const content = fs.readFileSync(CGROUP_V2_CPU_MAX, 'utf-8').trim();
        const parts = content.split(/\s+/);
        if (parts.length === 2) {
            const quota = parts[0];
            const period = parseInt(parts[1], 10);
            if (quota !== 'max' && !isNaN(period) && period > 0) {
                const quotaNum = parseInt(quota, 10);
                if (!isNaN(quotaNum) && quotaNum > 0) {
                    cachedCpuQuota = quotaNum / period; // CPU cores allocated
                    return cachedCpuQuota;
                }
            }
        }
    } catch {
        // Not v2 or not readable
    }

    // cgroup v1: separate quota and period files
    try {
        const quotaContent = fs.readFileSync(CGROUP_V1_CPU_QUOTA, 'utf-8').trim();
        const periodContent = fs.readFileSync(CGROUP_V1_CPU_PERIOD, 'utf-8').trim();
        const quota = parseInt(quotaContent, 10);
        const period = parseInt(periodContent, 10);
        if (quota > 0 && period > 0) {
            cachedCpuQuota = quota / period; // CPU cores allocated
            return cachedCpuQuota;
        }
    } catch {
        // Not v1 or not readable
    }

    // No CPU quota found - container has full access to host CPUs
    cachedCpuQuota = os.cpus().length;
    return cachedCpuQuota;
}

function memoryLimitBytes() {
    if (cachedMemoryLimit !== null) return cachedMemoryLimit;

    for (const path of [CGROUP_V2_MEMORY_MAX, CGROUP_V1_MEMORY_LIMIT]) {
        try {
            const raw = fs.readFileSync(path, 'utf-8').trim();
            if (raw === 'max') {
                continue;
            }
            const value = Number(raw);
            if (Number.isFinite(value) && value > 0 && value < UNLIMITED_FLOOR) {
                cachedMemoryLimit = value;
                return value;
            }
        } catch {
            // Not present on this platform or cgroup version; try the next.
        }
    }
    // No memory limit - return null to indicate "unbounded"
    cachedMemoryLimit = null;
    return null;
}

// Percent of container CPU quota used, averaged over the interval since the previous
// sample. Tracks deltas rather than totals so the reading is instantaneous.
function createCpuSampler() {
    let lastUsage = process.cpuUsage();
    let lastAt = Date.now();

    return function sampleCpuPercent() {
        const now = Date.now();
        const elapsedMs = Math.max(now - lastAt, 1);
        const delta = process.cpuUsage(lastUsage);
        const usedMicros = delta.user + delta.system;

        lastUsage = process.cpuUsage();
        lastAt = now;

        const cpuQuota = readCpuQuota(); // Number of CPU cores allocated
        const maxMicros = elapsedMs * 1000 * cpuQuota; // Max microseconds we could use in this interval

        if (maxMicros <= 0) return 0;
        return Math.min(100, (usedMicros / maxMicros) * 100);
    };
}

function sampleMemoryPercent() {
    const rss = process.memoryUsage().rss;
    const limit = memoryLimitBytes();

    if (limit === null || limit <= 0) {
        // No memory limit - report as undefined rather than misleading low value
        return NaN;
    }

    return Math.min(100, (rss / limit) * 100);
}

module.exports = { createCpuSampler, sampleMemoryPercent, memoryLimitBytes, readCpuQuota };