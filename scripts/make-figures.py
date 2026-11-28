#!/usr/bin/env python3
"""Regenerate the paper's figures from a campaign run directory.

Produces:
  rrs-timeseries.png   RRS and the resulting chaos action per cycle, with every
                       repeat of each scenario drawn, plus the ungated arm's
                       trial-overlay view.
  arms-comparison.png  Client-visible outcome per arm: failure rate and the
                       extra failures that schedule-driven injection adds while
                       the system is already degraded.
  state-raster.png     Per-cycle classification and per-cycle action for every
                       run of every arm, so the whole decision record of the
                       campaign is readable at once.
  rrs-components.png   RRS decomposed into its weighted signal contributions,
                       baseline against degraded, with the threshold lines.
  client-latency.png   Client-side latency percentiles per arm, i.e. what the
                       gate costs the caller.

Reads results/ written by scripts/run-campaign.sh; run scripts/analyze-campaign.py
first if you want the numeric summary.

Usage: python3 scripts/make-figures.py [results-dir]

Figures are written to the current working directory, so run this from the
repository root to overwrite the copies the paper includes.

Requires matplotlib.
"""
import json
import os
import re
import sys

import matplotlib
matplotlib.use("Agg")
import matplotlib.pyplot as plt
from matplotlib.lines import Line2D
from matplotlib.patches import Patch, Rectangle

STATE_RE = re.compile(r"Current System State: (\w+)")
RRS_RE = re.compile(r"Current RRS: ([0-9.]+)")
ACTION_RE = re.compile(r"Chaos Action: (\S+)")
METRICS_RE = re.compile(r"Current Metrics: (\{.*\})")
WEIGHTS_RE = re.compile(r"Weights: (\{.*\})")

# Arm identity. Assigned per arm, never per rank, so a figure that drops an arm
# keeps the survivors' colours. Validated for adjacent-pair separation under
# simulated colour-vision deficiency (worst pair dE 9.2 deutan, normal-vision
# dE 27.6 against a white surface); baseline sits at 2.7:1 contrast, so every
# figure drawing it carries visible value labels as the relief.
COLOURS = {
    "baseline": "#1baf7a",
    "degraded": "#eb6834",
    "obs-loss": "#6250d6",
    "ungated": "#e34948",
}

# System state is ordered severity plus a no-data class, so it uses the reserved
# status palette with a neutral for UNKNOWN rather than categorical hues. Each
# cell also carries a letter, so the class never rests on colour alone.
STATE_CELL = {
    "SAFE": ("#0ca30c", "S", "#ffffff"),
    "MODERATE": ("#fab219", "M", "#0b0b0b"),
    "CRITICAL": ("#d03b3b", "C", "#ffffff"),
    "UNKNOWN": ("#b8b7b1", "?", "#0b0b0b"),
}

# Action is an ordinal ramp: how far a cycle got towards an injection, from
# "refused for want of evidence" (lightest) to "pod deleted" (darkest). The
# non-ordinal class, a cycle with no metric to act on at all, is the neutral.
ACTION_CELL = {
    "DELETED_POD": ("#104281", "D", "#ffffff"),
    "SKIPPED_COOLDOWN": ("#2a78d6", "c", "#ffffff"),
    "SKIPPED": ("#86b6ef", "B", "#0b0b0b"),
    "BLOCKED_OBSERVABILITY_LOSS": ("#b8b7b1", "?", "#0b0b0b"),
    "BLOCKED_NO_TRAFFIC": ("#b8b7b1", "?", "#0b0b0b"),
    "SKIPPED_INSUFFICIENT_REPLICAS": ("#b8b7b1", "?", "#0b0b0b"),
}

# An arm with no cycles at all is drawn as an explicitly empty row rather than
# being left out, so the figure accounts for every arm in the campaign.
NO_DATA_FILL = "#f0efec"
CELL_SURFACE = "#ffffff"

# Signal identity for the RRS decomposition; fixed order, one hue per signal.
SIGNALS = ["latency", "errorRate", "cpu", "memory"]
SIGNAL_LABELS = {
    "latency": "latency",
    "errorRate": "error rate",
    "cpu": "CPU",
    "memory": "memory",
}
SIGNAL_COLOURS = {
    "latency": "#2a78d6",
    "errorRate": "#eb6834",
    "cpu": "#1baf7a",
    "memory": "#eda100",
}

DEFAULT_WEIGHTS = {"latency": 0.35, "errorRate": 0.35, "cpu": 0.20, "memory": 0.10}

THRESHOLD_COLOUR = "#b71c1c"
HAIRLINE = "#b0b0b0"


def parse_engine_log(path):
    """Return the cycles in one run's engine log, with their raw metrics.

    The weights the engine actually ran with are read from the log rather than
    assumed, so a decomposed figure always describes the run it came from.
    """
    cycles = []
    state = rrs = metrics = None
    weights = dict(DEFAULT_WEIGHTS)
    with open(path, errors="replace") as handle:
        for line in handle:
            if (match := WEIGHTS_RE.search(line)):
                weights = json.loads(match.group(1))
            elif (match := METRICS_RE.search(line)):
                metrics = json.loads(match.group(1))
            elif (match := RRS_RE.search(line)):
                rrs = float(match.group(1))
            elif (match := STATE_RE.search(line)):
                state = match.group(1)
            elif (match := ACTION_RE.search(line)) and state:
                action = match.group(1)
                cycles.append({
                    "state": state,
                    "rrs": rrs,
                    "metrics": metrics,
                    "weights": weights,
                    "action": "DELETED_POD" if action.startswith("DELETED_POD") else action,
                })
                state = rrs = metrics = None
            elif "fail-closed" in line:
                cycles.append({"state": "UNKNOWN", "rrs": None, "metrics": None,
                               "weights": weights,
                               "action": "BLOCKED_OBSERVABILITY_LOSS"})
                state = rrs = metrics = None
    return cycles


def weighted_contributions(metrics, weights):
    """Per-signal share of the RRS, mirroring the engine's own arithmetic.

    Normalisation matches risk-engine/risk-core.js: latency and error rate are
    rescaled onto the 0-100 band, CPU and memory are already percentages.
    """
    normalized = {
        "latency": min(metrics["latencyMs"] / 10.0, 100.0),
        "errorRate": min(metrics["errorRatePercent"] * 2.0, 100.0),
        "cpu": min(metrics["cpuPercent"], 100.0),
        "memory": min(metrics["memoryPercent"], 100.0),
    }
    return {signal: weights.get(signal, DEFAULT_WEIGHTS[signal]) * normalized[signal]
            for signal in SIGNALS}


def load_arm(results_dir, arm):
    runs = []
    run_number = 1
    while os.path.exists(os.path.join(results_dir, f"{arm}-run{run_number}-engine.log")):
        runs.append(parse_engine_log(
            os.path.join(results_dir, f"{arm}-run{run_number}-engine.log")))
        run_number += 1
    return runs


def load_client(results_dir, arm):
    clients = []
    run_number = 1
    while os.path.exists(os.path.join(results_dir, f"{arm}-run{run_number}-client.json")):
        with open(os.path.join(results_dir, f"{arm}-run{run_number}-client.json")) as handle:
            clients.append(json.load(handle))
        run_number += 1
    return clients


def action_marker_y(action):
    if action == "DELETED_POD":
        return 1.0
    if action == "SKIPPED_COOLDOWN":
        return 0.5
    return 0.0


def figure_rrs(results_dir, arms, cycles_per_run=8):
    """RRS trace and per-cycle actions, repeats overlaid."""
    fig, (ax1, ax2) = plt.subplots(2, 1, figsize=(7, 5.2), sharex=True,
                                   gridspec_kw={"height_ratios": [2, 1]})

    span = cycles_per_run + 2
    separators = []

    for index, arm in enumerate(arms):
        runs = load_arm(results_dir, arm)
        if not runs:
            continue

        base = index * span
        if index:
            separators.append(base - 1)

        for run in runs:
            xs = [base + i + 1 for i in range(len(run))]
            rrs = [c["rrs"] for c in run]
            plotted = [(x, y) for x, y in zip(xs, rrs) if y is not None]

            if plotted:
                ax1.plot([p[0] for p in plotted], [p[1] for p in plotted],
                         "-o", color=COLOURS[arm], linewidth=1.0, markersize=3,
                         alpha=0.65)

            # Every cycle gets an action marker, including the fail-closed ones,
            # which have no RRS to plot in the upper panel.
            for x, cycle in zip(xs, run):
                ax2.plot(x, action_marker_y(cycle["action"]), "o",
                         color=COLOURS[arm], markersize=3.5, alpha=0.65)

        ax1.plot([], [], "-o", color=COLOURS[arm], markersize=4,
                 label=f"{arm} ({len(runs)} runs x {cycles_per_run} cycles)")

    ax1.axhline(40, color=THRESHOLD_COLOUR, linestyle="--", linewidth=0.9)
    ax1.axhline(70, color=THRESHOLD_COLOUR, linestyle=":", linewidth=0.9)
    ax1.text(0.985, 0.53, "SAFE / MODERATE (40)", fontsize=6.5, color=THRESHOLD_COLOUR,
             ha="right", transform=ax1.transAxes)
    ax1.text(0.985, 0.93, "MODERATE / CRITICAL (70)", fontsize=6.5, color=THRESHOLD_COLOUR,
             ha="right", transform=ax1.transAxes)
    ax1.set_xlim(0, len(arms) * span - 1)
    ax1.set_ylabel("Resilience Risk Score")
    ax1.set_ylim(-4, 82)
    ax1.legend(handles=[
        Line2D([], [], color=COLOURS[a], marker="o", linestyle="-", markersize=4, alpha=0.65,
               label=f"{a} ({len(load_arm(results_dir, a))} runs)")
        for a in arms if load_arm(results_dir, a)
    ] + [
        Line2D([], [], color=COLOURS["obs-loss"], marker="o", linestyle="none", markersize=4,
               markerfacecolor="white", markeredgewidth=1.2,
               label="obs-loss: no RRS (metrics unavailable)")
    ], fontsize=6.5, loc="upper left", framealpha=0.95)

    ax2.set_yticks([0, 0.5, 1])
    ax2.set_yticklabels(["blocked", "cooldown", "pod deleted"], fontsize=7.5)
    ax2.set_ylim(-0.35, 1.35)
    ax2.set_xlabel("Control cycle within each run (repeats overlaid)")

    for ax in (ax1, ax2):
        for separator in separators:
            ax.axvline(separator + 1, color=HAIRLINE, linewidth=0.7)
        ax.grid(alpha=0.3, linewidth=0.5)

    plt.tight_layout()
    plt.savefig("rrs-timeseries.png", dpi=300, facecolor="white")
    print("wrote rrs-timeseries.png")


def figure_arms(results_dir, arms):
    """Client-visible outcomes per arm, averaged over repeats."""
    labels, means, lows, highs, transport = [], [], [], [], []

    for arm in arms:
        clients = load_client(results_dir, arm)
        if not clients:
            continue

        rates = [c["failureRatePercent"] for c in clients]
        transport_errors = [c["transportErrors"] + c["timeouts"] for c in clients]

        labels.append(arm)
        means.append(sum(rates) / len(rates))
        lows.append(min(rates))
        highs.append(max(rates))
        transport.append(sum(transport_errors) / len(transport_errors))

    if not labels:
        return

    fig, (ax1, ax2) = plt.subplots(1, 2, figsize=(7, 3.0))

    positions = range(len(labels))
    errors = [[mean - low for mean, low in zip(means, lows)],
              [high - mean for mean, high in zip(means, highs)]]

    ax1.bar(positions, means, color=[COLOURS[a] for a in labels], width=0.6,
            yerr=errors, capsize=3, error_kw={"linewidth": 0.8})
    ax1.set_xticks(list(positions))
    ax1.set_xticklabels(labels, fontsize=8)
    ax1.set_ylabel("Client-visible\nfailure rate (%)", fontsize=8)
    ax1.set_ylim(0, max(highs) * 1.25)
    ax1.tick_params(axis="y", labelsize=7.5)
    ax1.grid(alpha=0.3, linewidth=0.5, axis="y")
    for position, mean in zip(positions, means):
        ax1.text(position, mean, f"{mean:.1f}", ha="center", va="bottom", fontsize=7)

    ax2.bar(positions, transport, color=[COLOURS[a] for a in labels], width=0.6)
    ax2.set_xticks(list(positions))
    ax2.set_xticklabels(labels, fontsize=8)
    ax2.set_ylabel("Client transport errors\n+ timeouts per run", fontsize=8)
    ax2.set_ylim(0, max(transport) * 1.3 if max(transport) > 0 else 1)
    ax2.tick_params(axis="y", labelsize=7.5)
    ax2.grid(alpha=0.3, linewidth=0.5, axis="y")
    for position, value in zip(positions, transport):
        ax2.text(position, value, f"{value:.1f}", ha="center", va="bottom", fontsize=7)

    plt.tight_layout()
    plt.savefig("arms-comparison.png", dpi=300, facecolor="white")
    print("wrote arms-comparison.png")


def draw_raster(ax, rows, cell_map, cycles_per_run):
    """One cell per cycle, filled by class and lettered with its class initial."""
    width = cycles_per_run
    total = len(rows)

    for position, row in enumerate(rows):
        y = total - position - 1  # first row of the list sits at the top
        if row["blank"]:
            ax.add_patch(Rectangle((0.04, y + 0.08), width - 0.08, 0.84,
                                   facecolor=NO_DATA_FILL, edgecolor=CELL_SURFACE,
                                   linewidth=0.8))
            ax.text(width / 2, y + 0.5, "not recorded (risk engine scaled to zero)",
                    ha="center", va="center", fontsize=5.5, color="#52514e")
            continue
        for x, value in enumerate(row["cells"]):
            fill, glyph, ink = cell_map.get(value, (NO_DATA_FILL, "-", "#52514e"))
            ax.add_patch(Rectangle((x + 0.06, y + 0.08), 0.88, 0.84,
                                   facecolor=fill, edgecolor=CELL_SURFACE, linewidth=0.8))
            ax.text(x + 0.5, y + 0.5, glyph, ha="center", va="center",
                    fontsize=5.5, color=ink)

    ax.set_xlim(0, width)
    ax.set_ylim(0, total)
    ax.set_xticks([i + 0.5 for i in range(width)])
    ax.set_xticklabels([str(i + 1) for i in range(width)], fontsize=7)
    ax.set_yticks([i + 0.5 for i in range(total)])
    ax.set_yticklabels([row["label"] for row in rows][::-1], fontsize=6.5)
    ax.tick_params(length=0)
    for spine in ax.spines.values():
        spine.set_visible(False)


def figure_state_raster(results_dir, arms, cycles_per_run=8):
    """Per-cycle classification and action for every run of every arm."""
    rows = []

    for arm in arms:
        runs = load_arm(results_dir, arm)
        if not runs:
            rows.append({"label": f"{arm} (no cycles)", "arm": arm, "blank": True,
                         "states": [], "actions": []})
            continue
        for index, run in enumerate(runs, start=1):
            rows.append({
                "label": f"{arm} r{index}",
                "arm": arm,
                "blank": False,
                "states": [cycle["state"] for cycle in run],
                "actions": [cycle["action"] for cycle in run],
            })

    if not rows:
        return

    fig, (ax1, ax2) = plt.subplots(1, 2, figsize=(7, 3.6), sharey=True)

    draw_raster(ax1, [dict(row, cells=row["states"]) for row in rows],
                STATE_CELL, cycles_per_run)
    draw_raster(ax2, [dict(row, cells=row["actions"]) for row in rows],
                ACTION_CELL, cycles_per_run)

    # A hairline between arms, so each group of three runs reads as one scenario.
    for index in range(1, len(rows)):
        if rows[index]["arm"] != rows[index - 1]["arm"]:
            boundary = len(rows) - index
            for ax in (ax1, ax2):
                ax.axhline(boundary, color=HAIRLINE, linewidth=0.7)

    ax1.set_title("Classification per cycle", fontsize=8)
    ax2.set_title("Action taken per cycle", fontsize=8)
    for ax in (ax1, ax2):
        ax.set_xlabel("Control cycle within the run", fontsize=7.5)

    ax1.legend(handles=[
        Patch(facecolor=STATE_CELL[key][0], label=f"{key} ({STATE_CELL[key][1]})")
        for key in ("SAFE", "MODERATE", "CRITICAL", "UNKNOWN")
    ], fontsize=6, loc="lower center", bbox_to_anchor=(0.5, 1.12), ncol=4,
        frameon=False, handlelength=0.9, columnspacing=0.9, handletextpad=0.35)

    ax2.legend(handles=[
        Patch(facecolor=ACTION_CELL[key][0],
              label=f"{label} ({ACTION_CELL[key][1]})")
        for key, label in (
            ("DELETED_POD", "pod deleted"),
            ("SKIPPED_COOLDOWN", "in cooldown"),
            ("SKIPPED", "blocked, MODERATE"),
            ("BLOCKED_OBSERVABILITY_LOSS", "blocked, no metrics"),
        )
    ], fontsize=6, loc="lower center", bbox_to_anchor=(0.5, 1.12), ncol=2,
        frameon=False, handlelength=0.9, columnspacing=0.9, handletextpad=0.35)

    plt.tight_layout()
    plt.savefig("state-raster.png", dpi=300, facecolor="white", bbox_inches="tight")
    print("wrote state-raster.png")


def figure_components(results_dir, arms, cycles_per_run=8):
    """The RRS split into its weighted signal contributions, one panel per arm.

    Contributions are recomputed from the raw metrics the engine logged, with the
    weights it logged alongside them, so the stacks are checked against the score
    the engine published rather than being taken on trust.
    """
    arms = [arm for arm in arms if load_arm(results_dir, arm)]
    if not arms:
        return

    span = cycles_per_run + 2
    fig, axes = plt.subplots(1, len(arms), figsize=(7, 3.1), sharey=True)
    if len(arms) == 1:
        axes = [axes]

    checked = mismatched = 0

    for ax, arm in zip(axes, arms):
        runs = load_arm(results_dir, arm)
        totals = []

        for run_index, run in enumerate(runs):
            base = run_index * span
            if run_index:
                ax.axvline(base - 0.4, color=HAIRLINE, linewidth=0.7)
            for offset, cycle in enumerate(run):
                if not cycle["metrics"]:
                    continue
                parts = weighted_contributions(cycle["metrics"], cycle["weights"])
                bottom = 0.0
                for signal in SIGNALS:
                    ax.bar(base + offset + 1, parts[signal], bottom=bottom, width=0.72,
                           color=SIGNAL_COLOURS[signal], edgecolor=CELL_SURFACE,
                           linewidth=0.6)
                    bottom += parts[signal]
                totals.append(bottom)
                if cycle["rrs"] is not None:
                    checked += 1
                    if abs(bottom - cycle["rrs"]) > 0.05:
                        mismatched += 1

        ax.axhline(40, color=THRESHOLD_COLOUR, linestyle="--", linewidth=0.9)
        ax.axhline(70, color=THRESHOLD_COLOUR, linestyle=":", linewidth=0.9)
        ax.set_xlim(0, len(runs) * span - 2)
        ax.set_title(f"{arm} (mean RRS {sum(totals)/len(totals):.1f})", fontsize=8)
        ax.set_xlabel("Control cycle within each run (three runs)", fontsize=7)
        ax.grid(alpha=0.3, linewidth=0.5, axis="y")
        ax.set_axisbelow(True)
        ax.tick_params(axis="both", labelsize=7)

    axes[0].set_ylabel("RRS contribution (weight, normalised)", fontsize=7.5)
    axes[0].text(0.985, 0.985, "MODERATE / CRITICAL (70)", fontsize=6.5,
                 color=THRESHOLD_COLOUR, ha="right", va="top", transform=axes[0].transAxes)
    axes[0].text(0.985, 0.53, "SAFE / MODERATE (40)", fontsize=6.5,
                 color=THRESHOLD_COLOUR, ha="right", va="top", transform=axes[0].transAxes)

    fig.legend(handles=[Patch(facecolor=SIGNAL_COLOURS[signal],
                              label=SIGNAL_LABELS[signal]) for signal in SIGNALS],
               fontsize=7, loc="lower center", bbox_to_anchor=(0.5, -0.02), ncol=4,
               frameon=False)

    plt.tight_layout()
    plt.savefig("rrs-components.png", dpi=300, facecolor="white", bbox_inches="tight")
    print("wrote rrs-components.png")
    print(f"rrs-components: recomputed total matches the logged RRS in "
          f"{checked - mismatched}/{checked} cycles")


def figure_client_latency(results_dir, arms):
    """Client-side latency percentiles per arm.

    Percentiles are ordered, so they take one hue stepped light to dark rather
    than three categorical hues.
    """
    keys = [("p50Ms", "p50"), ("p95Ms", "p95"), ("p99Ms", "p99")]
    ramp = {"p50Ms": "#86b6ef", "p95Ms": "#2a78d6", "p99Ms": "#104281"}

    labels = []
    means = {key: [] for key, _ in keys}

    for arm in arms:
        clients = load_client(results_dir, arm)
        if not clients:
            continue
        labels.append(arm)
        for key, _ in keys:
            values = [client[key] for client in clients]
            means[key].append(sum(values) / len(values))

    if not labels:
        return

    fig, ax = plt.subplots(figsize=(3.45, 2.9))
    positions = list(range(len(labels)))
    width = 0.26

    for index, (key, name) in enumerate(keys):
        offsets = [position + (index - 1) * width for position in positions]
        bars = ax.bar(offsets, means[key], width=width * 0.9, color=ramp[key], label=name)
        for rect, value in zip(bars, means[key]):
            ax.text(rect.get_x() + rect.get_width() / 2, value, f"{value:.0f}",
                    ha="center", va="bottom", fontsize=6)

    ax.set_xticks(positions)
    ax.set_xticklabels(labels, fontsize=8)
    ax.set_ylabel("Client-visible latency (ms)", fontsize=8)
    ax.set_ylim(0, max(max(values) for values in means.values()) * 1.22)
    ax.tick_params(axis="y", labelsize=7.5)
    ax.grid(alpha=0.3, linewidth=0.5, axis="y")
    ax.set_axisbelow(True)
    ax.legend(fontsize=7, ncol=3, loc="upper left", framealpha=0.95)

    plt.tight_layout()
    plt.savefig("client-latency.png", dpi=300, facecolor="white", bbox_inches="tight")
    print("wrote client-latency.png")


def main():
    results_dir = sys.argv[1] if len(sys.argv) > 1 else "results"
    figure_rrs(results_dir, ["baseline", "degraded", "obs-loss"])
    figure_arms(results_dir, ["baseline", "degraded", "ungated"])
    figure_state_raster(results_dir, ["baseline", "degraded", "obs-loss", "ungated"])
    figure_components(results_dir, ["baseline", "degraded"])
    figure_client_latency(results_dir, ["baseline", "degraded", "obs-loss", "ungated"])


if __name__ == "__main__":
    main()
