"""Wire validation shared by the generated models and operations. Failures raise ValueError."""
from collections.abc import Callable, Iterable, Iterator, Mapping
from dataclasses import fields, is_dataclass
from urllib.parse import urlencode

MAX_SAFE_INTEGER = 9007199254740991
PAGE_LIMIT = (1, 100)


def mapping(value: object) -> dict:
    if not isinstance(value, dict):
        raise ValueError("Expected a JSON object")
    return value


def field(value: Mapping, key: str):
    if key not in value:
        raise ValueError(f"Missing field {key}")
    return value[key]


def optional(value: Mapping, key: str, decode: Callable):
    return None if value.get(key) is None else decode(value[key])


def nullable(decode: Callable) -> Callable:
    return lambda value: None if value is None else decode(value)


def string(value: object) -> str:
    if not isinstance(value, str):
        raise ValueError("Expected a string")
    return value


def boolean(value: object) -> bool:
    if not isinstance(value, bool):
        raise ValueError("Expected a boolean")
    return value


def number(value: object) -> float:
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        raise ValueError("Expected a number")
    return value


def integer(minimum: int | None = None, maximum: int | None = None) -> Callable[[object], int]:
    def decode(value: object) -> int:
        if (type(value) is not int or abs(value) > MAX_SAFE_INTEGER
                or (minimum is not None and value < minimum) or (maximum is not None and value > maximum)):
            raise ValueError("Expected an integer within the contract bounds")
        return value
    return decode


def literal(options: tuple) -> Callable:
    def decode(value: object):
        if isinstance(value, bool) != isinstance(options[0], bool) or value not in options:
            raise ValueError(f"Expected one of {options}")
        return value
    return decode


def enum(kind) -> Callable:
    return lambda value: kind(string(value))


def array(decode: Callable) -> Callable[[object], list]:
    def decode_all(value: object) -> list:
        if not isinstance(value, list):
            raise ValueError("Expected a JSON array")
        return [decode(item) for item in value]
    return decode_all


def encode(value):
    """Serialize a generated model, omitting optional fields that are absent."""
    if is_dataclass(value):
        names = getattr(type(value), "_wire_names", {})
        return {names.get(item.name, item.name): encode(getattr(value, item.name)) for item in fields(value)
                if not (item.name in type(value)._optional and getattr(value, item.name) is None)}
    if isinstance(value, list):
        return [encode(item) for item in value]
    if isinstance(value, dict):
        return {key: encode(item) for key, item in value.items()}
    return value


# Operation arguments. Each is validated before any credential or network access.

def idempotency_key(value: object) -> str:
    if not isinstance(value, str) or not value:
        raise ValueError("This operation requires a non-empty Idempotency-Key")
    return value


def page_limit(value: object) -> int | None:
    if value is None:
        return None
    if type(value) is not int or not PAGE_LIMIT[0] <= value <= PAGE_LIMIT[1]:
        raise ValueError("A page limit must be an integer from 1 to 100")
    return value


def integer_parameter(value: object, minimum: int | None, maximum: int | None, required: bool) -> int | None:
    if value is None and not required:
        return None
    return integer(minimum, maximum)(value)


def text_parameter(value: object, required: bool) -> str | None:
    if value is None and not required:
        return None
    return string(value)


def octets(value: object) -> bytes:
    if not isinstance(value, (bytes, bytearray)):
        raise ValueError("Expected bytes")
    return bytes(value)


def query(pairs: Iterable[tuple[str, object]]) -> str:
    present = [(key, str(value)) for key, value in pairs if value is not None]
    return "?" + urlencode(present) if present else ""


def route_prefix(prefix: object) -> str:
    """A discovered capability route: a canonical /api/v1/ path without query or trailing slash."""
    from . import is_canonical_api_path
    if not isinstance(prefix, str) or "?" in prefix or prefix.endswith("/") or not is_canonical_api_path(prefix):
        raise ValueError("A canonical capability route prefix is required")
    return prefix


def cursor(value: object) -> str | None:
    if value is None:
        return None
    if not isinstance(value, str) or not value:
        raise ValueError("A page cursor must be a non-empty string")
    return value


def pages(fetch: Callable[[str | None], object]) -> Iterator:
    """Iterate every item, passing each opaque nextCursor back unchanged until it is absent or null."""
    after = None
    while True:
        page = fetch(after)
        items, next_cursor = (page.items, page.nextCursor) if not isinstance(page, dict) else (
            array(lambda item: item)(field(page, "items")), page.get("nextCursor"))
        yield from items
        after = cursor(next_cursor)
        if after is None:
            return
