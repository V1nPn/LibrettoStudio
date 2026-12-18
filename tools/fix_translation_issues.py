#!/usr/bin/env python3
"""Застосовує куровані виправлення перекладів Figaro.

Використовує ті самі таблиці, що й `scan_translation_issues.py`; `sourceText`
і токени оригіналу не змінює. Повторний запуск ідемпотентний.
"""

from __future__ import annotations

import json
import re
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

from scan_translation_issues import (  # noqa: E402
    ACTS,
    BAD,
    CACHE,
    CACHE_EXACT,
    FIX,
    LINE_EXACT,
    LINE_TOKENS,
    surface,
)


def write_json(path: str, data: object) -> None:
    with open(path, "w", encoding="utf-8") as handle:
        json.dump(data, handle, ensure_ascii=False, indent=2)
        handle.write("\n")


def fix_meaning(meaning: str) -> str:
    for token in sorted(LINE_TOKENS, key=len, reverse=True):
        meaning = re.sub(r"\b" + re.escape(token) + r"\b", LINE_TOKENS[token], meaning)
    return meaning


for path in ACTS:
    data = json.load(open(path, encoding="utf-8"))
    changed = 0
    for scene in data.get("scenes", []):
        for line in scene.get("lines", []):
            src = str(line.get("sourceText") or "").strip()
            meaning = str(line.get("meaning") or "")
            next_meaning = fix_meaning(meaning)
            if src in LINE_EXACT:
                next_meaning = LINE_EXACT[src]
            if next_meaning != meaning:
                line["meaning"] = next_meaning
                changed += 1
            for word in line.get("words", []):
                key = surface(word.get("text"))
                literal = str(word.get("literal") or "")
                if literal in BAD.get(key, set()) and key in FIX:
                    word["literal"] = FIX[key]
                    changed += 1
                    if key == "contino":
                        word["note"] = "зм.-ласк. від conte (граф)"
                        changed += 1
    if changed:
        write_json(path, data)
        print(f"{path}: {changed} field(s) fixed")

cache = json.load(open(CACHE, encoding="utf-8"))
changed = 0
for key, value in list(cache.items()):
    value = str(value or "")
    if key in CACHE_EXACT and value != CACHE_EXACT[key]:
        cache[key] = CACHE_EXACT[key]
        changed += 1
        continue
    if key.startswith("word:"):
        word_key = surface(key[5:])
        if value in BAD.get(word_key, set()) and word_key in FIX:
            cache[key] = FIX[word_key]
            changed += 1
    elif key.startswith("line:"):
        src = key[5:]
        next_value = fix_meaning(value)
        if src in LINE_EXACT:
            next_value = LINE_EXACT[src]
        if next_value != value:
            cache[key] = next_value
            changed += 1
if changed:
    write_json(CACHE, cache)
    print(f"{CACHE}: {changed} field(s) fixed")
