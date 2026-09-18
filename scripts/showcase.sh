#!/usr/bin/env bash
#
# showcase.sh — one command that cold-starts the whole stack, opens the live
# views, and runs the narrated demonstration.
#
# It composes the existing pieces rather than reimplementing them:
#   doc/description.md s5  -> cluster, images, manifests, baseline
#   scripts/demo.sh          -> the three narrated phases
#   scripts/watch-stats.sh   -> the client-visible outcome view
#   scripts/kill.sh --stop   -> teardown afterwards
#
# The demonstration itself runs in this terminal (foreground), so you read the
# narration where you launched it; the spawned windows are the live views.
#
# Usage:
#   bash scripts/showcase.sh
#
# Options:
#   --rebuild      force a rebuild of all four images
#   --no-windows   do not spawn the live view windows
#   --no-browser   do not open the Grafana / decision tabs
#   --no-demo      bring everything up and open the views, then stop
#
# Environment (read by demo.sh):
#   DEMO_PHASE1_SECONDS  DEMO_PHASE2_SECONDS  DEMO_PHASE3_SECONDS
#   DEMO_KEEP_RUNNING    defaults to true here, so the localhost views survive
#                        the demonstration; see the note at the end.
#
set -uo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
K8S_DIR="$REPO_ROOT/k8s"

MANIFESTS=(prometheus.yaml grafana.yaml services.yaml deployments.yaml loadgen.yaml)
DEPLOYMENTS=(service-a service-b risk-engine prometheus grafana loadgen)
IMAGE_NAMES=(
    adaptive-chaos-service-a:local
    adaptive-chaos-service-b:local
    adaptive-chaos-risk-engine:local
    adaptive-chaos-loadgen:local
)
IMAGE_DIRS=(service-a service-b risk-engine loadgen)
# "svc local:remote"
FORWARDS=("risk-engine 3002:3002" "grafana 3003:3000" "loadgen 3005:3005")
GRAFANA_URL="http://localhost:3003"
DECISION_URL="http://localhost:3002/decision"

REBUILD=false WINDOWS=true BROWSER=true RUN_DEMO=true

for arg in "$@"; do
    case "$arg" in
        --rebuild)    REBUILD=true ;;
        --no-windows) WINDOWS=false ;;
        --no-browser) BROWSER=false ;;
        --no-demo)    RUN_DEMO=false ;;
        -h|--help)    sed -n '2,27p' "${BASH_SOURCE[0]}"; exit 0 ;;
        *) printf 'unknown option: %s\n' "$arg" >&2; exit 2 ;;
    esac
done

STATE_DIR="$(mktemp -d /tmp/adaptive-chaos-showcase.XXXXXX)"
PF_PIDS=()

banner() {
    printf '\n\033[1m========================================================\033[0m\n'
    printf '\033[1m  %s\033[0m\n' "$1"
    printf '\033[1m========================================================\033[0m\n'
}
note() { printf '  %s\n' "$*"; }
good() { printf '  \033[32m%s\033[0m\n' "$*"; }
warn() { printf '  \033[33m%s\033[0m\n' "$*"; }
die()  { printf '\033[31merror:\033[0m %s\n' "$*" >&2; cleanup; exit 1; }

cleanup() {
    if [ "${#PF_PIDS[@]}" -gt 0 ]; then
        for pid in "${PF_PIDS[@]}"; do kill "$pid" 2>/dev/null; done
    fi
    rm -rf "$STATE_DIR"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

wait_for_port() {
    local port="$1" tries=60
    while [ "$tries" -gt 0 ]; do
        if (exec 3<>"/dev/tcp/127.0.0.1/$port") 2>/dev/null; then
            exec 3<&- 3>&-; return 0
        fi
        sleep 0.25; tries=$((tries - 1))
    done
    return 1
}

detect_terminal() {
    local t
    for t in konsole kitty xfce4-terminal x-terminal-emulator xterm; do
        command -v "$t" >/dev/null 2>&1 && { printf '%s' "$t"; return 0; }
    done
    return 1
}

spawn_window() {
    local title="$1"; shift
    case "$TERMINAL" in
        konsole)
            konsole --hold --workdir "$REPO_ROOT" -p tabtitle="$title" \
                -e "$@" >/dev/null 2>&1 & ;;
        kitty)
            kitty --hold --title "$title" --workdir "$REPO_ROOT" \
                "$@" >/dev/null 2>&1 & ;;
        xfce4-terminal)
            xfce4-terminal --hold --title="$title" \
                --working-directory="$REPO_ROOT" -e "$(printf '%q ' "$@")" \
                >/dev/null 2>&1 & ;;
        *)
            "$TERMINAL" -T "$title" -e "$@" >/dev/null 2>&1 & ;;
    esac
}

TERMINAL="$(detect_terminal || true)"

# ============================================================== 1. preflight ==
banner "1/8  Preflight"
for tool in docker minikube kubectl; do
    command -v "$tool" >/dev/null 2>&1 && note "found        $tool" \
        || die "$tool not found in PATH"
done
[ -n "$TERMINAL" ] && note "terminal     $TERMINAL" \
                   || warn "no terminal emulator found — live views will be skipped"

# ================================================================ 2. cluster ==
banner "2/8  Cluster"
if minikube status 2>/dev/null | grep -q 'host: Running'; then
    good "minikube already running"
else
    note "starting minikube (first start takes a minute or two)"
    minikube start --driver=docker || die "minikube start failed"
    good "minikube started"
fi
kubectl get nodes >/dev/null 2>&1 || die "cluster unreachable via kubectl"

# Point this shell's docker at minikube's daemon. Every manifest carries
# imagePullPolicy: Never, so images must be built in there, not on the host.
eval "$(minikube -p minikube docker-env --shell bash)" \
    || die "could not read minikube docker-env"
good "docker pointed at minikube's daemon"

# ================================================================= 3. images ==
banner "3/8  Images"
for i in "${!IMAGE_NAMES[@]}"; do
    img="${IMAGE_NAMES[$i]}"; dir="${IMAGE_DIRS[$i]}"
    if $REBUILD || ! docker image inspect "$img" >/dev/null 2>&1; then
        note "building     $img"
        if ! docker build -t "$img" "$REPO_ROOT/$dir" \
                >"$STATE_DIR/build-$dir.log" 2>&1; then
            tail -20 "$STATE_DIR/build-$dir.log" >&2
            die "build failed: $img"
        fi
        good "built        $img"
    else
        note "present      $img"
    fi
done

# ============================================================== 4. manifests ==
banner "4/8  Deploying"
apply_args=()
for m in "${MANIFESTS[@]}"; do apply_args+=(-f "$K8S_DIR/$m"); done
kubectl apply "${apply_args[@]}" >/dev/null || die "kubectl apply failed"
good "manifests applied"

# =============================================================== 5. baseline ==
banner "5/8  Resetting to baseline"
# demo.sh restores these on exit but not on entry, so the entry state is ours.
kubectl scale deployment/prometheus  --replicas=1 >/dev/null 2>&1
kubectl scale deployment/risk-engine --replicas=1 >/dev/null 2>&1
kubectl scale deployment/loadgen     --replicas=1 >/dev/null 2>&1
kubectl set env deployment/service-a FAILURE_RATE=0.05 >/dev/null 2>&1
note "prometheus=1  risk-engine=1  loadgen=1  FAILURE_RATE=0.05"

for d in "${DEPLOYMENTS[@]}"; do
    if kubectl rollout status "deployment/$d" --timeout=150s >/dev/null 2>&1; then
        good "$d ready"
    else
        warn "$d not ready after 150s — continuing anyway"
    fi
done

# The views are only worth opening once the gate can actually score: Prometheus
# needs a scrape, and the risk engine needs a 30s cycle to compute an RRS.
note "waiting up to 90s for the gate's first verdict..."
deadline=$((SECONDS + 90))
while [ "$SECONDS" -lt "$deadline" ]; do
    verdict=$(kubectl exec deploy/risk-engine -- \
        wget -qO- http://localhost:3002/decision 2>/dev/null)
    case "$verdict" in
        *'"rrs":null'*|"") sleep 5 ;;
        *) good "gate is scoring"; break ;;
    esac
done
case "$verdict" in
    *'"rrs":null'*|"")
        warn "the gate has not scored yet — it should catch up early in the demo"
        warn "if it stays UNKNOWN, confirm the load generator is running" ;;
esac

# ========================================================= 6. port forwards ==
banner "6/8  Port forwards"
for spec in "${FORWARDS[@]}"; do
    svc="${spec%% *}"; ports="${spec#* }"
    kubectl port-forward "svc/$svc" "$ports" \
        >"$STATE_DIR/pf-$svc.log" 2>&1 &
    PF_PIDS+=($!)
    local_port="${ports%%:*}"
    if wait_for_port "$local_port"; then
        good "$svc -> localhost:$local_port"
    else
        warn "$svc forward did not come up; see $STATE_DIR/pf-$svc.log"
    fi
done

# ================================================================= 7. views ==
banner "7/8  Live views"
if $WINDOWS && [ -n "$TERMINAL" ]; then
    spawn_window "risk-engine decisions" bash -c \
        'printf "\033]0;risk-engine decisions\007"; exec kubectl logs deployment/risk-engine -f'
    sleep 1
    spawn_window "loadgen stats" bash "$REPO_ROOT/scripts/watch-stats.sh" 3005 5
    good "opened: risk-engine decisions, loadgen stats"
else
    note "windows skipped — tail the logs manually with:"
    note "  kubectl logs deployment/risk-engine -f"
    note "  bash scripts/watch-stats.sh 3005"
fi

if $BROWSER; then
    if command -v xdg-open >/dev/null 2>&1; then
        xdg-open "$GRAFANA_URL"   >/dev/null 2>&1 &
        sleep 1
        xdg-open "$DECISION_URL"  >/dev/null 2>&1 &
        good "opened: $GRAFANA_URL (admin/admin) and $DECISION_URL"
    else
        warn "xdg-open not found — open these manually:"
        note "  $GRAFANA_URL   dashboard 'Adaptive Chaos - Risk Gate'"
        note "  $DECISION_URL"
    fi
fi

# ================================================================ 8. demo ==
banner "8/8  Demonstration"
note "URLs while it runs:"
note "  $DECISION_URL          the gate's verdict, as JSON"
note "  $GRAFANA_URL           Grafana, admin/admin"
note "  http://localhost:9090  Prometheus"
note ""
# Left true so the views keep working after the run; demo.sh would otherwise
# scale the load generator to 0 on its way out. Override with DEMO_KEEP_RUNNING=false.
export DEMO_KEEP_RUNNING="${DEMO_KEEP_RUNNING:-true}"

if $RUN_DEMO; then
    bash "$REPO_ROOT/scripts/demo.sh"
else
    note "--no-demo: stack is up and views are live. Ctrl-C here to clean up."
    note "run the demonstration with:  bash scripts/demo.sh"
    while true; do sleep 3600; done
fi

# ============================================================== wrap up =====
banner "Showcase complete"
note "The cluster is still up and the views are still live."
note "To stop everything:   bash scripts/kill.sh --stop -y"
note "To remove everything: bash scripts/kill.sh --all  -y"
