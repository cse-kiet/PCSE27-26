#!/usr/bin/env bash
#
# run-campaign.sh — executes the evaluation campaign.
#
# Four arms are measured against a continuously running in-cluster load
# generator:
#
#   1. baseline       FAILURE_RATE=0.05, gate active
#   2. degraded       FAILURE_RATE=0.5,  gate active
#   3. obs-loss       Prometheus scaled to zero, gate active (expect fail-closed)
#   4. ungated        FAILURE_RATE=0.5, risk engine scaled to zero, a pod is
#                     deleted every 90s regardless of system state
#
# Each arm runs RUNS times. A run restarts the risk engine so its log holds
# exactly that run's cycles and the cooldown state is reset, making the repeats
# independent. The load generator's counters are reset at the start of each run
# so client-visible outcomes are scoped to the same window.
#
# Outputs land in results/:
#   <arm>-run<N>-engine.log    raw risk-engine log for the run
#   <arm>-run<N>-client.json   load-generator stats for the same window
#   <arm>-run<N>-layout.json   pod layout before/after, for self-heal timing
#
# Requires: a cluster with the k8s/ manifests applied and the load generator
# running. Run from the repository root.
#
# Usage: bash scripts/run-campaign.sh [arm ...]     (default: all four arms)

set -uo pipefail

RESULTS_DIR="${RESULTS_DIR:-results}"
CYCLES="${CYCLES:-8}"
RUNS="${RUNS:-3}"
CHECK_INTERVAL_S=30
# The engine evaluates once at startup, so N cycles span (N-1) intervals; the
# extra margin covers startup and log flush.
RUN_SECONDS=$(( CHECK_INTERVAL_S * (CYCLES - 1) + 20 ))
UNGATED_DELETE_INTERVAL_S=90
DEGRADED_FAILURE_RATE=0.5
BASELINE_FAILURE_RATE=0.05

mkdir -p "$RESULTS_DIR"

log() { printf '[campaign] %s\n' "$*"; }
err() { printf '[campaign] ERROR: %s\n' "$*" >&2; }

# Track background PIDs for cleanup
INJECTOR_PIDS=()

cleanup() {
    # Kill any background injectors
    for pid in "${INJECTOR_PIDS[@]}"; do
        if kill -0 "$pid" 2>/dev/null; then
            kill "$pid" 2>/dev/null || true
            wait "$pid" 2>/dev/null || true
        fi
    done
    # Restore baseline state
    kubectl scale deployment/prometheus --replicas=1 >/dev/null 2>&1 || true
    kubectl scale deployment/risk-engine --replicas=1 >/dev/null 2>&1 || true
    kubectl set env deployment/service-a FAILURE_RATE="$BASELINE_FAILURE_RATE" >/dev/null 2>&1 || true
}
trap cleanup EXIT INT TERM

# Run kubectl with error checking
k8s() {
    if ! kubectl "$@"; then
        err "kubectl $* failed"
        return 1
    fi
}

restart_engine() {
    log "restarting risk-engine"
    k8s rollout restart deployment/risk-engine
    k8s rollout status deployment/risk-engine --timeout=120s
}

reset_client_counters() {
    log "resetting loadgen counters"
    k8s exec deploy/loadgen -- wget -qO- --post-data='' http://localhost:3005/reset
}

capture_run() {
    local arm="$1" run="$2"
    log "capturing $arm run $run"
    k8s logs deployment/risk-engine > "$RESULTS_DIR/$arm-run$run-engine.log" 2>&1
    k8s exec deploy/loadgen -- wget -qO- http://localhost:3005/stats \
        > "$RESULTS_DIR/$arm-run$run-client.json"
    k8s get pods -l app=service-a -o json \
        > "$RESULTS_DIR/$arm-run$run-layout.json"
}

# A single measured run: fresh engine state, fresh client counters, one window.
run_once() {
    local arm="$1" run="$2"
    log "=== $arm run $run/$RUNS (${RUN_SECONDS}s) ==="
    restart_engine
    reset_client_counters
    sleep "$RUN_SECONDS"
    capture_run "$arm" "$run"
}

set_failure_rate() {
    log "setting FAILURE_RATE=$1"
    k8s set env deployment/service-a FAILURE_RATE="$1"
    k8s rollout status deployment/service-a --timeout=180s
}

wait_for_error_convergence() {
    # The error-rate query averages over a 1-minute window, so a fresh failure
    # rate takes about two minutes to be fully reflected in the score.
    log "waiting 130s for the 1m rate windows to converge on the new failure rate"
    sleep 130
}

arm_baseline() {
    set_failure_rate "$BASELINE_FAILURE_RATE"
    sleep 20
    for run in $(seq 1 "$RUNS"); do run_once baseline "$run"; done
}

arm_degraded() {
    set_failure_rate "$DEGRADED_FAILURE_RATE"
    wait_for_error_convergence
    for run in $(seq 1 "$RUNS"); do run_once degraded "$run"; done
}

arm_obs_loss() {
    # Explicitly restore the healthy baseline: the point of this arm is that the
    # services are healthy but unobservable, so blocking must be attributable to
    # the missing metrics and not to a degraded system.
    set_failure_rate "$BASELINE_FAILURE_RATE"
    log "scaling Prometheus to zero replicas"
    k8s scale deployment/prometheus --replicas=0
    sleep 15
    for run in $(seq 1 "$RUNS"); do run_once obs-loss "$run"; done
    log "restoring Prometheus"
    k8s scale deployment/prometheus --replicas=1
    k8s rollout status deployment/prometheus --timeout=180s
}

arm_ungated() {
    set_failure_rate "$DEGRADED_FAILURE_RATE"
    wait_for_error_convergence
    log "scaling the risk engine to zero; chaos is now schedule-driven"
    k8s scale deployment/risk-engine --replicas=0
    sleep 10

    for run in $(seq 1 "$RUNS"); do
        log "=== ungated run $run/$RUNS (${RUN_SECONDS}s) ==="
        reset_client_counters

        # Schedule-based injection: one pod every UNGATED_DELETE_INTERVAL_S,
        # with no reference to system state.
        (
            end=$(( $(date +%s) + RUN_SECONDS ))
            while [ "$(date +%s)" -lt "$end" ]; do
                pod=$(k8s get pods -l app=service-a -o jsonpath='{.items[0].metadata.name}' 2>/dev/null || true)
                if [ -n "$pod" ]; then
                    k8s delete pod "$pod" --wait=false
                    log "ungated injection: deleted $pod"
                fi
                sleep "$UNGATED_DELETE_INTERVAL_S"
            done
        ) &
        local injector_pid=$!
        INJECTOR_PIDS+=("$injector_pid")

        sleep "$RUN_SECONDS"

        # Stop the injector rather than waiting on it: it sleeps for a full
        # injection interval between deletions, so waiting would stretch this
        # run's measurement window past the gated arms' and make the request
        # counts incomparable.
        kill "$injector_pid" 2>/dev/null || true
        wait "$injector_pid" 2>/dev/null || true
        # Remove from tracking array
        INJECTOR_PIDS=("${INJECTOR_PIDS[@]/$injector_pid}")

        k8s exec deploy/loadgen -- wget -qO- http://localhost:3005/stats \
            > "$RESULTS_DIR/ungated-run$run-client.json"
        k8s get pods -l app=service-a -o json \
            > "$RESULTS_DIR/ungated-run$run-layout.json"
        log "captured ungated run $run"
    done

    log "restoring the risk engine"
    k8s scale deployment/risk-engine --replicas=1
    k8s rollout status deployment/risk-engine --timeout=180s
}

ARMS=("$@")
if [ ${#ARMS[@]} -eq 0 ]; then
    ARMS=(baseline degraded obs-loss ungated)
fi

for arm in "${ARMS[@]}"; do
    case "$arm" in
        baseline) arm_baseline ;;
        degraded) arm_degraded ;;
        obs-loss) arm_obs_loss ;;
        ungated)  arm_ungated ;;
        *) err "unknown arm: $arm"; exit 1 ;;
    esac
done

log "campaign complete; results in $RESULTS_DIR/"