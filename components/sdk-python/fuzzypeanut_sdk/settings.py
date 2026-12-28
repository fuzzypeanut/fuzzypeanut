"""Pure settings v1 combining rules, not authorization or persistence."""
from collections.abc import Mapping, Sequence
import math
from typing import Any, Literal

Level = Literal["server", "organization", "personal"]
ORDER: tuple[Level, ...] = ("server", "organization", "personal")


def merge_lists(layers: Mapping[Level, Sequence[str] | None]) -> list[dict[str, str]]:
    """Ordered union of validated entries, retaining the highest source."""
    seen: set[str] = set()
    result: list[dict[str, str]] = []
    for source in ORDER:
        for value in layers.get(source) or ():
            if value not in seen:
                seen.add(value)
                result.append({"value": value, "source": source})
    return result


def resolve_override(layers: Mapping[Level, Mapping[str, Any] | None]) -> dict[str, Any] | None:
    """Select the lowest set value unless an earlier level has locked one."""
    result = None
    for source in ORDER:
        layer = layers.get(source)
        if layer is None:
            continue
        result = {"value": layer["value"], "source": source, "locked": layer.get("locked", False)}
        if result["locked"]:
            break
    return result


Endpoint = tuple[float, Level] | None


def _finite(value: Any) -> float:
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        raise ValueError("Non-finite setting limit/value")
    try:
        number = float(value)
    except OverflowError as error:
        raise ValueError("Non-finite setting limit/value") from error
    if not math.isfinite(number):
        raise ValueError("Non-finite setting limit/value")
    return number


def _clamp(value: float, source: Level, lower: Endpoint, upper: Endpoint) -> tuple[float, Level]:
    if lower is not None and value < lower[0]:
        return lower
    if upper is not None and value > upper[0]:
        return upper
    return value, source


def resolve_limit(layers: Mapping[Level, Mapping[str, float | None] | None],
                  chosen: float) -> dict[str, Any]:
    """Resolve inclusive bounds while preserving stored values and their sources."""
    chosen = _finite(chosen)
    lower: Endpoint = None
    upper: Endpoint = None
    for source in ORDER:
        layer = layers.get(source)
        if layer is None:
            continue
        lo, hi = _validated(layer)
        prior_lower, prior_upper = lower, upper
        if lo is not None:
            bound = _clamp(lo, source, prior_lower, prior_upper)
            if lower is None or bound[0] > lower[0]:
                lower = bound
        if hi is not None:
            bound = _clamp(hi, source, prior_lower, prior_upper)
            if upper is None or bound[0] < upper[0]:
                upper = bound
    return {"min": None if lower is None else lower[0],
            "max": None if upper is None else upper[0],
            "minSource": None if lower is None else lower[1],
            "maxSource": None if upper is None else upper[1],
            "value": _clamp(chosen, "personal", lower, upper)[0]}


Bounds = Mapping[str, float | None]


def _endpoints(bounds: Bounds) -> tuple[float | None, float | None]:
    lo, hi = bounds.get("min"), bounds.get("max")
    return (None if lo is None else _finite(lo), None if hi is None else _finite(hi))


def _validated(bounds: Bounds) -> tuple[float | None, float | None]:
    lo, hi = _endpoints(bounds)
    if lo is not None and hi is not None and lo > hi:
        raise ValueError("Inverted setting limit")
    return lo, hi


def _overrides(lo: float | None, hi: float | None, lower: tuple[float | None, float | None]) -> bool:
    return any((lo is not None and value < lo) or (hi is not None and value > hi)
               for value in lower if value is not None)


def limit_conflict(inherited: Bounds, proposal: Bounds | float | None) -> dict[str, Any] | None:
    """Check a shape-validated proposal. None clears a local value."""
    lo, hi = _validated(inherited)
    if proposal is None:
        return None
    if isinstance(proposal, Mapping):
        start, end = _endpoints(proposal)
    else:
        start = end = _finite(proposal)
    if (start is not None and end is not None and start > end) or _overrides(lo, hi, (start, end)):
        return {"code": "LIMIT_CONFLICT", "min": lo, "max": hi}
    return None


def affected_organizations(server: Bounds, organizations: Mapping[str, Bounds]) -> set[str]:
    """Compute server-side impact. Authorize and confirm in the service."""
    lo, hi = _validated(server)
    return {org for org, bounds in organizations.items() if _overrides(lo, hi, _validated(bounds))}


def can_write_override(declared: Sequence[Level], layers: Mapping[Level, Mapping[str, Any] | None],
                       target: Level, proposal: Mapping[str, Any] | None) -> bool:
    """Check the declared scope and locks of a validated override proposal. None clears."""
    levels = [level for level in ORDER if level in declared]
    for index, level in enumerate(levels):
        if level == target:
            return proposal is None or not proposal.get("locked", False) or index + 1 < len(levels)
        stored = layers.get(level)
        if stored is not None and stored.get("locked", False):
            return False
    return False
