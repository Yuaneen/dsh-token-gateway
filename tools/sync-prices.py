#!/usr/bin/env python3
"""Sync `BUILTIN_PRICES` in src/pricing.js with DeepSeek's published price list.

Why this exists
---------------
The table in `src/pricing.js` is a snapshot, and the README tells readers to
verify it against the vendor page before going to production. That is a
maintenance task nobody remembers to do, and hand-editing it is how the two
existing halves drifted: the flash entries were converted at roughly 7.14 CNY
per USD while the pro entries used 7.20.

What it does
------------
1. Fetches the vendor's Markdown source (the docs site serves a `.md` twin of
   every page, so this parses a real table instead of scraping rendered HTML).
2. Reads the **peak** column only — the plugin stores peak rates and derives
   off-peak with `pricing.peak.offPeakMultiplier`, so an off-peak number here
   would be double-discounted.
3. Checks the vendor still says off-peak is half of peak. If that changes, the
   plugin's multiplier is wrong and this tool says so before writing anything.
4. Converts CNY -> USD at an explicit rate and shows a per-field diff.
5. Writes only with `--write`. Without it, the run is read-only.

Usage
-----
    python tools/sync-prices.py                  # dry run, print the diff
    python tools/sync-prices.py --write          # update src/pricing.js
    python tools/sync-prices.py --check          # exit 1 on drift (for scripts)
    python tools/sync-prices.py --fixture tools/fixtures/pricing.zh-CN.md
    python tools/sync-prices.py --rate 7.35

Deliberately not wired into `npm run verify` or CI: the price page changing is
not a build failure, and a network flake must never fail a release. Run it when
you bump versions or when a bill looks wrong.

Requires only the Python standard library.
"""

from __future__ import annotations

import argparse
import re
import sys
import urllib.error
import urllib.request
from dataclasses import dataclass, field
from decimal import Decimal, InvalidOperation
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
PRICING_JS = ROOT / "src" / "pricing.js"
DEFAULT_URL = "https://api-docs.deepseek.com/zh-cn/quick_start/pricing.md"
DEFAULT_RATE = Decimal("7.2")

# The vendor bills these legacy names at the flash rate (footnote 1 on the price
# page). Keeping them aliased means a flash price change propagates.
DEFAULT_ALIASES = {
    "deepseek-v4-flash": "deepseek-flash",
    "deepseek-v4-flash-vision-exp": "deepseek-flash",
}

# Fields in the order src/pricing.js writes them.
FIELD_ORDER = ("input", "cacheRead", "cacheWrite", "output")

CURRENCY_SUFFIX = re.compile(r"(元|CNY|¥|RMB)", re.IGNORECASE)
FOOTNOTE = re.compile(r"[(（]\d+[)）]")


@dataclass
class VendorPrice:
    """Peak rates for one model, in CNY per 1M tokens."""

    peak: dict[str, Decimal] = field(default_factory=dict)
    off_peak: dict[str, Decimal] = field(default_factory=dict)


def fetch(url: str) -> str:
    request = urllib.request.Request(
        url,
        headers={"User-Agent": "dsh-token-gateway/sync-prices (+https://github.com/Yuaneen/dsh-token-gateway)"},
    )
    with urllib.request.urlopen(request, timeout=30) as response:
        charset = response.headers.get_content_charset() or "utf-8"
        return response.read().decode(charset, errors="replace")


def strip_cells(line: str) -> list[str]:
    return [cell.strip() for cell in line.strip().strip("|").split("|")]


def parse_amount(cell: str) -> Decimal | None:
    """`0.02元` -> Decimal('0.02'); anything unparseable -> None."""
    text = CURRENCY_SUFFIX.sub("", FOOTNOTE.sub("", cell)).strip()
    text = text.replace(",", "")
    if not text or not re.fullmatch(r"\d+(?:\.\d+)?", text):
        return None
    try:
        return Decimal(text)
    except InvalidOperation:
        return None


def classify_kind(label: str) -> str | None:
    # "未命中" must be tested first: it also contains "输入".
    if "未命中" in label:
        return "input"
    if "缓存命中" in label or "缓存读取" in label:
        return "cacheRead"
    if "输出" in label:
        return "output"
    return None


def classify_band(label: str) -> str | None:
    if "高峰" in label:
        return "peak"
    if "空闲" in label or "优惠" in label:
        return "off_peak"
    return None


def parse_prices(markdown: str) -> dict[str, VendorPrice]:
    """Extract peak and off-peak rates per model from the price table."""
    rows = [line for line in markdown.splitlines() if line.lstrip().startswith("|")]

    header_index = None
    model_columns: list[tuple[int, str]] = []
    for index, row in enumerate(rows):
        cells = strip_cells(row)
        found = [(i, FOOTNOTE.sub("", c).strip()) for i, c in enumerate(cells) if re.fullmatch(r"deepseek-[\w.\-]+", FOOTNOTE.sub("", c).strip())]
        if found:
            header_index = index
            model_columns = found
            break
    if header_index is None or not model_columns:
        raise SystemExit("could not find a model header row in the price table")

    prices = {name: VendorPrice() for _, name in model_columns}

    # The price rows do not follow the header directly — BASE URL, model version,
    # capabilities and more sit between them — so scan the whole table and pick
    # rows that classify as a price line instead of assuming contiguity.
    for row in rows[header_index + 1 :]:
        cells = strip_cells(row)
        if not cells or not cells[0].startswith("价格"):
            continue
        kind = next((k for cell in cells[1:3] if (k := classify_kind(cell))), None)
        band = next((b for cell in cells[1:3] if (b := classify_band(cell))), None)
        if kind is None or band is None:
            continue
        for column, model in model_columns:
            if column >= len(cells):
                continue
            amount = parse_amount(cells[column])
            if amount is None:
                continue
            target = prices[model].peak if band == "peak" else prices[model].off_peak
            target[kind] = amount

    if not any(price.peak for price in prices.values()):
        raise SystemExit("parsed the table but found no peak rates")
    return prices


def to_usd(cny: Decimal, rate: Decimal) -> Decimal:
    """Four decimal places, trailing zeros trimmed — the format the file uses."""
    value = (cny / rate).quantize(Decimal("0.0001"))
    return value.normalize() if value != 0 else Decimal("0")


def parse_current(source: str) -> dict[str, dict[str, Decimal]]:
    """Read the existing table so the diff is against real numbers, not guesses."""
    block = re.search(r"BUILTIN_PRICES\s*=\s*Object\.freeze\(\{(.*?)\n\}\)", source, re.S)
    if block is None:
        raise SystemExit("could not locate BUILTIN_PRICES in src/pricing.js")
    current: dict[str, dict[str, Decimal]] = {}
    for match in re.finditer(r"'([^']+)':\s*\{([^}]*)\}", block.group(1)):
        entry = {}
        for field_name, raw in re.findall(r"(\w+)\s*:\s*([\d.]+)", match.group(2)):
            entry[field_name] = Decimal(raw)
        current[match.group(1)] = entry
    return current


def render(entries: dict[str, dict[str, Decimal]]) -> str:
    lines = []
    for model, values in entries.items():
        parts = ", ".join(f"{name}: {values[name]}" for name in FIELD_ORDER if name in values)
        lines.append(f"  '{model}': {{ {parts} }},")
    return "\n".join(lines)


def format_delta(old: Decimal | None, new: Decimal) -> str:
    if old is None:
        return "new"
    if old == new:
        return "same"
    return f"{old} -> {new}"


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--url", default=DEFAULT_URL, help="price page Markdown source")
    parser.add_argument("--fixture", type=Path, help="read the Markdown from a file instead of the network")
    parser.add_argument("--rate", type=Decimal, default=DEFAULT_RATE, help="CNY per USD used for conversion")
    parser.add_argument("--write", action="store_true", help="update src/pricing.js in place")
    parser.add_argument("--check", action="store_true", help="exit 1 when the file is out of date")
    parser.add_argument("--no-aliases", action="store_true", help="do not mirror prices onto legacy model names")
    args = parser.parse_args()

    if args.rate <= 0:
        raise SystemExit("--rate must be positive")

    try:
        markdown = args.fixture.read_text(encoding="utf-8") if args.fixture else fetch(args.url)
    except (urllib.error.URLError, OSError) as error:
        raise SystemExit(f"could not read the price page: {error}") from error

    vendor = parse_prices(markdown)

    # The vendor states off-peak is half of peak. The plugin hardcodes the same
    # assumption as pricing.peak.offPeakMultiplier, so a change here is a real bug.
    warnings: list[str] = []
    for model, price in vendor.items():
        for kind, peak in price.peak.items():
            off = price.off_peak.get(kind)
            if off is None:
                continue
            expected = peak / 2
            if abs(off - expected) > Decimal("0.001"):
                warnings.append(f"{model}.{kind}: off-peak {off} CNY is not half of peak {peak} CNY")

    aliases = {} if args.no_aliases else DEFAULT_ALIASES

    proposed: dict[str, dict[str, Decimal]] = {}
    for model, price in vendor.items():
        if not price.peak:
            continue
        entry = {name: to_usd(cny, args.rate) for name, cny in price.peak.items()}
        # The vendor lists no separate cache-write rate; writing a cached prompt
        # costs the same as an uncached input token, which is what the current
        # table already assumes.
        entry.setdefault("cacheWrite", entry.get("input", Decimal("0")))
        proposed[model] = {name: entry[name] for name in FIELD_ORDER if name in entry}

    for alias, target in aliases.items():
        if target in proposed:
            proposed[alias] = dict(proposed[target])

    source = PRICING_JS.read_text(encoding="utf-8")
    current = parse_current(source)

    print(f"source : {args.fixture or args.url}")
    print(f"rate   : 1 USD = {args.rate} CNY")
    print(f"models : {', '.join(sorted(vendor))}")
    print()

    drifted = False
    merged = dict(current)
    for model, values in sorted(proposed.items()):
        print(f"{model}")
        for name in FIELD_ORDER:
            if name not in values:
                continue
            old = current.get(model, {}).get(name)
            new = values[name]
            marker = "  "
            if old != new:
                drifted = True
                marker = " *"
            cny = vendor.get(model, VendorPrice()).peak.get(name)
            origin = f"(= {cny} CNY)" if cny is not None else "(carried over)"
            print(f"  {name:<10} {format_delta(old, new):<24}{origin}{marker}")
        merged[model] = values
        print()

    untouched = sorted(set(current) - set(proposed))
    if untouched:
        print(f"not on the price page, left unchanged: {', '.join(untouched)}")
        for model in untouched:
            merged[model] = current[model]
        print()

    for warning in warnings:
        print(f"WARNING: {warning}", file=sys.stderr)
    if warnings:
        print(file=sys.stderr)

    if not drifted:
        print("up to date")
        return 0

    if args.check:
        print("out of date: run python tools/sync-prices.py --write")
        return 1
    if not args.write:
        print("dry run: pass --write to update src/pricing.js")
        return 0

    updated = re.sub(
        r"(BUILTIN_PRICES\s*=\s*Object\.freeze\(\{)(.*?)(\n\}\);)",
        lambda m: f"{m.group(1)}\n{render(merged)}{m.group(3)}",
        source,
        count=1,
        flags=re.S,
    )
    PRICING_JS.write_text(updated, encoding="utf-8")
    print(f"wrote {PRICING_JS.relative_to(ROOT)}")
    print("next: npm run verify  (the price table is covered by the pricing tests)")
    return 0


if __name__ == "__main__":
    sys.exit(main())
