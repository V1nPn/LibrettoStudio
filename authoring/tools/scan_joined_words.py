#!/usr/bin/env python3
"""Read-only scan for joined word tokens in Italian libretto data.

Flags tokens like `trentasei...quarantatre`, `pedante,dottoressa`, `flemma!Il`:
two letter sequences glued by punctuation inside a single `words[].text`.
Trailing ellipses (`Cinque...`) and apostrophes (`l'astuzia`) are legitimate
and ignored. French hyphenated tokens are out of scope by design.

Usage: python3 authoring/tools/scan_joined_words.py
"""
from __future__ import annotations

import json
import re
from collections import defaultdict
from pathlib import Path

from paths import IMPORTS_DIR, REPO_ROOT, RUNTIME_DATA  # noqa: E402

ROOT = REPO_ROOT
# Only Italian works. Chamber works in this repo are German / Latin.
DATA_FILES = sorted((RUNTIME_DATA / "mozart-figaro").glob("act*.json"))
DRAFT_FILES = sorted((IMPORTS_DIR / "mozart-figaro" / "draft" / "acts").glob("act*.json"))

# letter + separator + letter, where separator is , ; : ! ? or one or more dots/ellipsis
JOINED = re.compile(r"([A-Za-zÀ-ÖØ-öø-ÿŒœÆæ])(?:[,;:!?]|\.{2,}|…)([A-Za-zÀ-ÖØ-öø-ÿŒœÆæ])")


def report(files: list[Path]) -> int:
    hits: dict[str, list[str]] = defaultdict(list)
    for path in files:
        data = json.loads(path.read_text(encoding="utf-8"))
        for scene in data.get("scenes", []):
            for line in scene.get("lines", []):
                for word in line.get("words", []):
                    text = word.get("text", "")
                    if JOINED.search(text):
                        hits[text].append(
                            f"{path.relative_to(ROOT)} / {scene.get('id', '?')} / "
                            f"line {line.get('num', '?')}: {line.get('sourceText', '')!r}"
                        )

    total = sum(len(v) for v in hits.values())
    print(f"Joined Italian tokens: {len(hits)} unique, {total} occurrences")
    for text, places in sorted(hits.items()):
        print(f"\n  {text!r}  (x{len(places)})")
        for place in places[:5]:
            print(f"    - {place}")
        if len(places) > 5:
            print(f"    ... +{len(places) - 5} more")
    return total


if __name__ == "__main__":
    print("=== data/mozart-figaro ===")
    live = report(DATA_FILES)
    print("\n=== draft import ===")
    draft = report(DRAFT_FILES)
    print(f"\nTOTAL: {live + draft}")
