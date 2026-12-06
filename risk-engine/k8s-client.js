// k8s-client.js
// Async Kubernetes API client using native http/https (no shell-out).
// Replaces execFileSync kubectl calls with direct API calls.
// Supports: pod listing, eviction API, configmap for state persistence.

const http = require('http');
const https = require('https');
const { URL } = require('url');

// In-cluster configuration
const K8S_API_HOST = process.env.KUBERNETES_SERVICE_HOST || 'kubernetes';
const K8S_API_PORT = process.env.KUBERNETES_SERVICE_PORT || '443';
const K8S_API_BASE = `https://${K8S_API_HOST}:${K8S_API_PORT}`;
const SERVICE_ACCOUNT_PATH = '/var/run/secrets/kubernetes.io/serviceaccount';
const NAMESPACE_FILE = `${SERVICE_ACCOUNT_PATH}/namespace`;
const TOKEN_FILE = `${SERVICE_ACCOUNT_PATH}/token`;
const CA_FILE = `${SERVICE_ACCOUNT_PATH}/ca.crt`;

let cachedNamespace = null;
let cachedToken = null;

async function readFile(path) {
    const fs = require('fs').promises;
    return fs.readFile(path, 'utf-8');
}

async function getNamespace() {
    if (cachedNamespace) return cachedNamespace;
    try {
        cachedNamespace = (await readFile(NAMESPACE_FILE)).trim();
        return cachedNamespace;
    } catch {
        return 'default';
    }
}

async function getToken() {
    if (cachedToken) return cachedToken;
    try {
        cachedToken = (await readFile(TOKEN_FILE)).trim();
        return cachedToken;
    } catch {
        return null;
    }
}

function getAgent() {
    // Use the service account CA for TLS verification
    const fs = require('fs');
    if (fs.existsSync(CA_FILE)) {
        const ca = fs.readFileSync(CA_FILE);
        return new https.Agent({ ca, rejectUnauthorized: true });
    }
    // Fallback for local development (insecure)
    return new https.Agent({ rejectUnauthorized: false });
}

async function k8sRequest(method, path, body = null, namespace = null) {
    const token = await getToken();
    const ns = namespace || await getNamespace();

    const url = new URL(`${K8S_API_BASE}${path}`);
    const options = {
        method,
        hostname: K8S_API_HOST,
        port: K8S_API_PORT,
        path: url.pathname + url.search,
        headers: {
            'Authorization': `Bearer ${token}`,
            'Accept': 'application/json',
            'Content-Type': 'application/json',
        },
        agent: getAgent(),
        timeout: Number(process.env.KUBECTL_TIMEOUT_MS || 10000),
    };

    return new Promise((resolve, reject) => {
        const req = https.request(options, (res) => {
            let data = '';
            res.on('data', chunk => data += chunk);
            res.on('end', () => {
                if (res.statusCode >= 200 && res.statusCode < 300) {
                    try {
                        resolve(data ? JSON.parse(data) : {});
                    } catch {
                        resolve(data);
                    }
                } else {
                    let errMsg = `K8s API ${method} ${path} failed: ${res.statusCode}`;
                    try {
                        const err = JSON.parse(data);
                        errMsg += ` - ${err.message || JSON.stringify(err)}`;
                    } catch {
                        errMsg += ` - ${data}`;
                    }
                    const error = new Error(errMsg);
                    error.statusCode = res.statusCode;
                    error.body = data;
                    reject(error);
                }
            });
        });

        req.on('error', (err) => {
            reject(new Error(`K8s request failed: ${err.message}`));
        });

        req.on('timeout', () => {
            req.destroy();
            reject(new Error(`K8s request timeout after ${options.timeout}ms`));
        });

        if (body) {
            req.write(JSON.stringify(body));
        }
        req.end();
    });
}

// List pods matching label selector
async function listPods(labelSelector, namespace = null) {
    const ns = namespace || await getNamespace();
    const path = `/api/v1/namespaces/${ns}/pods?labelSelector=${encodeURIComponent(labelSelector)}`;
    return k8sRequest('GET', path);
}

// Get pod details
async function getPod(podName, namespace = null) {
    const ns = namespace || await getNamespace();
    const path = `/api/v1/namespaces/${ns}/pods/${encodeURIComponent(podName)}`;
    return k8sRequest('GET', path);
}

// Evict a pod using the Eviction subresource (respects PDB)
async function evictPod(podName, namespace = null, deleteOptions = {}) {
    const ns = namespace || await getNamespace();
    const path = `/api/v1/namespaces/${ns}/pods/${encodeURIComponent(podName)}/eviction`;
    const body = {
        apiVersion: 'policy/v1',
        kind: 'Eviction',
        metadata: { name: podName, namespace: ns },
        deleteOptions: {
            gracePeriodSeconds: 30,
            ...deleteOptions,
        },
    };
    return k8sRequest('POST', path, body);
}

// Delete a pod directly (bypasses PDB - use only when Eviction not available)
async function deletePod(podName, namespace = null, gracePeriodSeconds = 30) {
    const ns = namespace || await getNamespace();
    const path = `/api/v1/namespaces/${ns}/pods/${encodeURIComponent(podName)}?gracePeriodSeconds=${gracePeriodSeconds}`;
    return k8sRequest('DELETE', path);
}

// Get deployment status
async function getDeployment(deploymentName, namespace = null) {
    const ns = namespace || await getNamespace();
    const path = `/apis/apps/v1/namespaces/${ns}/deployments/${encodeURIComponent(deploymentName)}`;
    return k8sRequest('GET', path);
}

// ConfigMap operations for persistent state
async function getConfigMap(name, namespace = null) {
    const ns = namespace || await getNamespace();
    const path = `/api/v1/namespaces/${ns}/configmaps/${encodeURIComponent(name)}`;
    try {
        return await k8sRequest('GET', path);
    } catch (err) {
        if (err.statusCode === 404) return null;
        throw err;
    }
}

async function createConfigMap(name, data, namespace = null) {
    const ns = namespace || await getNamespace();
    const path = `/api/v1/namespaces/${ns}/configmaps`;
    const body = {
        apiVersion: 'v1',
        kind: 'ConfigMap',
        metadata: { name, namespace: ns },
        data,
    };
    return k8sRequest('POST', path, body);
}

async function updateConfigMap(name, data, namespace = null) {
    const ns = namespace || await getNamespace();
    const path = `/api/v1/namespaces/${ns}/configmaps/${encodeURIComponent(name)}`;
    const body = {
        apiVersion: 'v1',
        kind: 'ConfigMap',
        metadata: { name, namespace: ns },
        data,
    };
    return k8sRequest('PUT', path, body);
}

async function upsertConfigMap(name, data, namespace = null) {
    const existing = await getConfigMap(name, namespace);
    if (existing) {
        return updateConfigMap(name, data, namespace);
    }
    return createConfigMap(name, data, namespace);
}

// Cooldown state persistence
const COOLDOWN_CONFIGMAP = 'risk-engine-cooldown';
const COOLDOWN_KEY = 'lastChaosAt';

async function getLastChaosAt() {
    const cm = await getConfigMap(COOLDOWN_CONFIGMAP);
    if (cm && cm.data && cm.data[COOLDOWN_KEY]) {
        return parseInt(cm.data[COOLDOWN_KEY], 10);
    }
    return 0;
}

async function setLastChaosAt(timestamp) {
    await upsertConfigMap(COOLDOWN_CONFIGMAP, { [COOLDOWN_KEY]: String(timestamp) });
}

// Experiment tracking
const EXPERIMENT_CONFIGMAP = 'risk-engine-experiments';
const EXPERIMENT_KEY = 'experiments';

async function getExperiments() {
    const cm = await getConfigMap(EXPERIMENT_CONFIGMAP);
    if (cm && cm.data && cm.data[EXPERIMENT_KEY]) {
        try {
            return JSON.parse(cm.data[EXPERIMENT_KEY]);
        } catch {
            return [];
        }
    }
    return [];
}

async function saveExperiments(experiments) {
    await upsertConfigMap(EXPERIMENT_CONFIGMAP, { [EXPERIMENT_KEY]: JSON.stringify(experiments) });
}

async function recordExperimentStart(experiment) {
    const experiments = await getExperiments();
    experiments.push({ ...experiment, startTime: Date.now(), status: 'running' });
    // Keep last 1000
    if (experiments.length > 1000) experiments.shift();
    await saveExperiments(experiments);
    return experiment;
}

async function recordExperimentEnd(experimentId, outcome) {
    const experiments = await getExperiments();
    const idx = experiments.findIndex(e => e.id === experimentId);
    if (idx >= 0) {
        experiments[idx] = { ...experiments[idx], ...outcome, endTime: Date.now(), status: 'completed' };
        await saveExperiments(experiments);
    }
}

async function getActiveExperiments() {
    const experiments = await getExperiments();
    return experiments.filter(e => e.status === 'running');
}

async function getRecentExperiments(sinceMs = 3600000) {
    const experiments = await getExperiments();
    const cutoff = Date.now() - sinceMs;
    return experiments.filter(e => e.startTime > cutoff);
}

// Select a target pod for chaos injection
// Returns { podName, podInfo } or throws
async function selectTargetPod(labelSelector, namespace = null) {
    const pods = await listPods(labelSelector, namespace);
    const items = pods.items || [];

    if (items.length === 0) {
        throw new Error(`No pods found for selector: ${labelSelector}`);
    }

    // Filter for ready, non-terminating pods
    const candidates = items.filter(pod => {
        const ready = pod.status?.conditions?.some(c => c.type === 'Ready' && c.status === 'True');
        const terminating = !!pod.metadata?.deletionTimestamp;
        return ready && !terminating;
    });

    if (candidates.length === 0) {
        throw new Error(`No ready, non-terminating pods found for selector: ${labelSelector}`);
    }

    // Sort by start time (oldest first) for rolling-update friendly selection
    candidates.sort((a, b) => {
        const ta = new Date(a.metadata?.creationTimestamp || 0).getTime();
        const tb = new Date(b.metadata?.creationTimestamp || 0).getTime();
        return ta - tb;
    });

    const selected = candidates[0];
    return {
        podName: selected.metadata.name,
        podInfo: selected,
    };
}

// Verify pod recovery after experiment
async function verifyPodRecovery(labelSelector, expectedReady, namespace = null, timeoutMs = 120000) {
    const deadline = Date.now() + timeoutMs;
    const pollInterval = 2000;

    while (Date.now() < deadline) {
        const pods = await listPods(labelSelector, namespace);
        const ready = (pods.items || []).filter(pod =>
            pod.status?.conditions?.some(c => c.type === 'Ready' && c.status === 'True')
        ).length;

        if (ready >= expectedReady) {
            return { recovered: true, ready };
        }
        await new Promise(r => setTimeout(r, pollInterval));
    }

    const pods = await listPods(labelSelector, namespace);
    const ready = (pods.items || []).filter(pod =>
        pod.status?.conditions?.some(c => c.type === 'Ready' && c.status === 'True')
    ).length;
    return { recovered: false, ready, expected: expectedReady };
}

module.exports = {
    listPods,
    getPod,
    evictPod,
    deletePod,
    getDeployment,
    getConfigMap,
    createConfigMap,
    updateConfigMap,
    upsertConfigMap,
    getLastChaosAt,
    setLastChaosAt,
    recordExperimentStart,
    recordExperimentEnd,
    getActiveExperiments,
    getRecentExperiments,
    selectTargetPod,
    verifyPodRecovery,
    COOLDOWN_CONFIGMAP,
    EXPERIMENT_CONFIGMAP,
};