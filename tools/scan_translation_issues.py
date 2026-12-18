#!/usr/bin/env python3
"""Read-only сканер підозрілих італійських глос і перекладів рядків.

Перевіряє згенеровані дані Figaro та кеш збагачення. Не змінює файли.
"""

from __future__ import annotations

import glob
import json
import re

BAD_ARTICLE_GLOSS = {"він", "вона", "воно", "його", "її", "це", "Це"}
BAD_TITLES = {"Г-н", "Сэр", "Містер", "пан", "пане..."}
ARTICLES = {"il", "lo", "la", "i", "gli", "gl", "un", "uno", "una"}

issues: list[str] = []


def note(kind: str, where: str, detail: str) -> None:
    issues.append(f"{kind}\t{where}\t{detail}")


for path in sorted(glob.glob("data/mozart-figaro/act*.json")):
    data = json.load(open(path, encoding="utf-8"))
    for scene in data.get("scenes", []):
        for line in scene.get("lines", []):
            where = f"{path}:{line.get('id', '?')}"
            meaning = str(line.get("meaning") or "")
            src = str(line.get("sourceText") or "").strip()
            if src == "Se vuol ballare" and meaning != "Якщо він хоче потанцювати":
                note("line-incipit", where, f"{src} -> {meaning!r}")
            if re.match(r"^(Г-н|Сэр|Містер|Контин)", meaning):
                note("line-title", where, meaning)
            for word in line.get("words", []):
                text = str(word.get("text") or "").lower().strip(".,;:!?")
                literal = str(word.get("literal") or "")
                if text in ARTICLES and literal in BAD_ARTICLE_GLOSS:
                    note("article-as-pronoun", where, f"{text} -> {literal!r}")
                elif text == "contino" and "граф" not in literal.lower():
                    note("contino", where, literal)
                elif text == "signor" and literal in BAD_TITLES:
                    note("signor", where, literal)
                elif text == "se" and literal == "себе":
                    note("se", where, literal)
                elif text == "si" and literal == "якщо / так":
                    note("si", where, literal)
                elif text == "vuol" and literal == "Він хоче":
                    note("vuol", where, literal)

cache_path = "data/cache/enrich/mozart-figaro/translations-it-uk.json"
cache = json.load(open(cache_path, encoding="utf-8"))
checks = {
    "word:contino": ("графеня", "contino"),
    "word:signor": ("пане", "signor"),
    "word:il": ("(арт.)", "article"),
    "word:se": ("якщо", "se"),
    "word:vuol": ("хоче", "vuol"),
    "line:Se vuol ballare": ("потанцювати", "line-incipit"),
    "line:signor Contino,": ("графеня", "line-title"),
}
for key, (expected, kind) in checks.items():
    value = str(cache.get(key, ""))
    if expected not in value:
        note(f"cache-{kind}", cache_path, f"{key} -> {value!r}")

for issue in issues:
    print(issue)
print(f"\nTOTAL: {len(issues)}")
