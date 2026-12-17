"""Estimate journey energy from stored SoC samples, without additional vehicle reads."""

from bisect import bisect_left, bisect_right
from typing import Any

GAP_SECONDS = 8 * 3600


def estimate_trips(trips: list[dict[str, Any]], readings: list[dict[str, Any]], capacity: float,
                   average: float | None) -> None:
    """Allocate each non-charging battery drop once across trips sharing the interval."""
    times = [r["ts"] for r in readings]
    windows: dict[int, list[tuple[int, float]]] = {}
    used = [0.0] * len(trips)
    uncertain = set()
    shared = set()
    for i, trip in enumerate(trips):
        if not trip["distance"] or trip["end"] <= trip["start"]:
            uncertain.add(i)
            continue
        start, end = trip["start"], trip["end"]
        first = bisect_right(times, start) - 1
        last = bisect_left(times, end)
        if first < 0 or last >= len(times):
            uncertain.add(i)
        for j in range(max(0, first), min(last, len(times) - 1)):
            # A trip can span checks. Only its fraction in this window competes for this drop.
            seconds = min(end, times[j + 1]) - max(start, times[j])
            weight = trip["distance"] * seconds / (end - start)
            windows.setdefault(j, []).append((i, weight))

    for j, group in windows.items():
        prev, cur = readings[j], readings[j + 1]
        if (cur["ts"] - prev["ts"] > GAP_SECONDS or prev["charging"] != 0 or cur["charging"] != 0
                or cur["soc"] > prev["soc"]):
            uncertain.update(i for i, _ in group)
            continue
        drop = (prev["soc"] - cur["soc"]) * capacity / 100
        total = sum(weight for _, weight in group)
        for i, weight in group:
            used[i] += drop * weight / total
            if len(group) > 1:
                shared.add(i)

    for i, trip in enumerate(trips):
        distance = trip["distance"]
        if used[i] > 0 and i not in uncertain:
            kwh = used[i]
            source = "shared" if i in shared else "battery"
        elif distance and average:
            kwh = distance / average
            source = "average"
        else:
            kwh = source = None
        trip.update(usedKwh=kwh, efficiency=distance / kwh if kwh else None, energySource=source)


def recent_efficiency(readings: list[dict[str, Any]], capacity: float) -> float | None:
    """Distance-weighted fallback for journeys without usable battery samples."""
    distance = energy = 0.0
    for a, b in zip(readings, readings[1:]):
        if (b["ts"] - a["ts"] > GAP_SECONDS or a["charging"] != 0 or b["charging"] != 0
                or a["odometer"] is None or b["odometer"] is None):
            continue
        moved = b["odometer"] - a["odometer"]
        drop = a["soc"] - b["soc"]
        if moved > 0 and drop > 0:
            distance += moved
            energy += drop * capacity / 100
    return distance / energy if distance >= 10 and energy else None
