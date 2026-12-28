#!/usr/bin/env python3
"""Read-only аудит перекладів італійського лібрето «Весілля Фігаро».

Сканує всі act-файли й увесь кеш збагачення: підстрочні глоси, переклади
рядків і значення словника. Нічого не змінює; для виправлень є
`authoring/tools/fix_translation_issues.py`, який використовує ті самі таблиці.
"""

from __future__ import annotations

import glob
import json
import re
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent / "libretto_enrich"))
from figaro_lexicon import FROM_LINE, FROM_SURFACE  # noqa: E402
from paths import AUTHORING_DATA, RUNTIME_DATA  # noqa: E402

ACTS = sorted((RUNTIME_DATA / "mozart-figaro").glob("act*.json"))
CACHE = AUTHORING_DATA / "cache" / "enrich" / "mozart-figaro" / "translations-it-uk.json"

# Підозрілі глоси, які вже траплялися в Figaro. Ключ — surface: нижній регістр,
# пунктуація з країв прибрана, апострофи й діакритика збережені.
BAD: dict[str, set[str]] = {
    "il": {"він", "це", "Це"},
    "i": {"І"},
    "gli": {"їх"},
    "lo": {"Ви знаєте,"},
    "se": {"себе"},
    "sé": {"Я сам"},
    "si": {"якщо / так"},
    "ma": {"моя"},
    "ne": {"не"},
    "ci": {"на"},
    "vi": {"Ви"},
    "ti": {"ти"},
    "ei": {"і"},
    "or": {"золото"},
    "ad": {"а"},
    "ai": {"маю"},
    "della": {"З цієї точки зору:"},
    "delle": {"Деякі з них"},
    "dei": {"Богові"},
    "degli": {"Богові"},
    "dopo": {"Після цього"},
    "deh": {"Дех"},
    "uom": {"Уооо"},
    "s'io": {"Я знаю."},
    "ch'ei": {"що ви"},
    "tai": {"таї"},
    "tanti": {"Багато хто"},
    "quella": {"Це... це..."},
    "quello": {"Це... це..."},
    "una": {"Один"},
    "son": {"його / її"},
    "sono": {"Вони"},
    "è": {"Це"},
    "era": {"Це було"},
    "sarà": {"Це буде"},
    "sia": {"або"},
    "ho": {"Я маю"},
    "posso": {"Я можу."},
    "puoi": {"Ви можете."},
    "vuoi": {"Ви хочете?"},
    "vuole": {"Він хоче"},
    "vo'": {"Я хочу"},
    "vorrebbe": {"Він хотів би"},
    "viene": {"Він приїжджає"},
    "venne": {"Він прийшов"},
    "fango": {"грязь"},
    "fe'": {"Фей"},
    "spargete": {"розпайте"},
    "sposa": {"невеста"},
    "signora": {"г-жа"},
    "contessina": {"Контенціна", "Контесіні"},
    "contino": {"Контингент"},
    "signor": {"Г-н", "пан", "пане..."},
}

FIX: dict[str, str] = {
    "il": "(арт.)",
    "i": "(арт. мн.)",
    "gli": "йому / їм (арт. мн.)",
    "lo": "його / це (арт.)",
    "se": "якщо",
    "sé": "себе",
    "si": "ся / себе",
    "ma": "але",
    "ne": "про це / цього",
    "ci": "нас / нам / тут",
    "vi": "вас / вам",
    "ti": "тебе / тобі",
    "ei": "він / вони",
    "or": "зараз / тепер",
    "ad": "до / у",
    "ai": "(прийм. + арт.)",
    "della": "(прийм. + арт.)",
    "delle": "(прийм. + арт.)",
    "dei": "(прийм. + арт.)",
    "degli": "(прийм. + арт.)",
    "dopo": "після",
    "deh": "ну / о",
    "uom": "людина",
    "s'io": "якщо я",
    "ch'ei": "що він / що вона",
    "tai": "такі",
    "tanti": "багато",
    "quella": "та / те",
    "quello": "той / те",
    "una": "(арт.) / одна",
    "son": "є",
    "sono": "є",
    "è": "є",
    "era": "був / була",
    "sarà": "буде",
    "sia": "є / буде",
    "ho": "маю",
    "posso": "можу",
    "puoi": "можеш",
    "vuoi": "хочеш",
    "vuole": "хоче",
    "vo'": "хочу",
    "vorrebbe": "хотів би",
    "viene": "приходить",
    "venne": "прийшов",
    "fango": "бруд",
    "fe'": "віра",
    "spargete": "розсипте",
    "sposa": "наречена",
    "signora": "пані",
    "contessina": "графинечка",
    "contino": "графеня",
    "signor": "пане",
}

# Росіянізми й помилкові імена в рядкових перекладах.
LINE_TOKENS: dict[str, str] = {
    "містера": "пана",
    "містер": "пане",
    "Мистер": "Пане",
    "мистер": "пане",
    "Сэр": "Пане",
    "сэр": "пане",
    "Г-н": "Пане",
    "г-н": "пане",
    "невесты": "нареченої",
    "невесту": "наречену",
    "невеста": "наречена",
    "Контесіні": "графинечко",
    "Конта": "графа",
    "Конт": "граф",
    "грязь": "бруд",
    "твердость": "твердість",
    "Войди": "Увійди",
    "войди": "увійди",
    "нежна": "ніжна",
    "уже": "вже",
}

LINE_EXACT: dict[str, str] = {
    "Se vuol ballare": "Якщо він хоче потанцювати",
    "Signor Contino,": "Пане графеня,",
    "signor Contino,": "Пане графеня,",
    "il caro Contino,": "Дороге графеня,",
}

# Рядки, перекладені з повного літературного перекладу «Весілля Фігаро».
# Їхні значення окремі від глос-орієнтованих LINE_EXACT/FROM_LINE.
LITERARY_ALLOW: dict[str, str] = {
    "mozart-figaro-1-7-73": "Але ж я знову застукав його.",
    "mozart-figaro-2-2-158": "Мій чоловік, о Боги! Я загинула!",
    "mozart-figaro-2-8-35": "Я збентежений",
    "mozart-figaro-2-8-38": "Він збентежений",
    "mozart-figaro-2-8-58": "наскільки ж",
    "mozart-figaro-3-2-01": "Ну ж бо, зберися з духом (наберися сміливості): скажи йому,",
    "mozart-figaro-4-12-04": "Ах, у грудях б'ється серце!",
    "mozart-figaro-4-12-31": "Яка добросерда дружина!",
}

CACHE_EXACT: dict[str, str] = {
    "word:contino": "графеня (зм.-ласк. від conte)",
    "word:signor": "пане",
    "word:il": "(арт.)",
    "word:se": "якщо",
    "word:si": "ся / себе",
    "word:vuol": "хоче",
    "word:ballare": "танцювати",
    "line:Se vuol ballare": "Якщо він хоче потанцювати",
    "line:signor Contino,": "Пане графеня,",
    "line:Signor Contino,": "Пане графеня,",
    "line:il caro Contino,": "Дороге графеня,",
}


def surface(value: object) -> str:
    return str(value or "").strip().lower().strip('.,;:!?…()[]{}"«»„“”<>/\\')


def line_tokens(meaning: str) -> list[str]:
    found = []
    for token in sorted(LINE_TOKENS, key=len, reverse=True):
        if re.search(r"\b" + re.escape(token) + r"\b", meaning):
            found.append(token)
    return found


issues: list[tuple[str, str, str]] = []


def note(kind: str, where: str, detail: str) -> None:
    issues.append((kind, where, detail))


def scan_acts() -> None:
    for path in ACTS:
        data = json.load(open(path, encoding="utf-8"))
        for scene in data.get("scenes", []):
            for line in scene.get("lines", []):
                where = f"{path}:{line.get('id', '?')}"
                meaning = str(line.get("meaning") or "")
                src = str(line.get("sourceText") or "").strip()
                if not meaning.strip():
                    note("line-empty", where, f"{src!r} has empty meaning")
                elif not re.search(r"[А-Яа-яІіЇїЄєҐґ]", meaning):
                    note("line-no-uk", where, f"{src!r} -> {meaning!r}")
                if re.match(r"^[,.;:!?)]", meaning) and not re.match(r"^\s*[,.;:!?…]", src):
                    note("line-punct", where, f"{src!r} -> {meaning!r}")
                for marker in ("Duettino", "Terzetto", "Recitativo", "Cavatina", "Finale", "Impressum"):
                    if marker in meaning and marker not in src:
                        note("line-marker", where, f"{marker!r} leaked into {meaning!r}")
                if re.search(r"\bN\.\s*\d+", meaning) and not re.search(r"\bN\.\s*\d+", src):
                    note("line-marker", where, f"section number leaked into {meaning!r}")
                expected = FROM_LINE.get(src, LINE_EXACT.get(src, ""))
                if expected and meaning != expected and meaning != LITERARY_ALLOW.get(line.get('id')):
                    note("line-exact", where, f"{src!r} -> {meaning!r}")
                for token in line_tokens(meaning):
                    note("line-token", where, f"{token!r} -> {LINE_TOKENS[token]!r}")
                for word in line.get("words", []):
                    key = surface(word.get("text"))
                    literal = str(word.get("literal") or "")
                    if not literal.strip():
                        note("word-literal-empty", where, f"{key}: empty literal")
                        continue
                    expected_word = FROM_SURFACE.get(key, "")
                    if expected_word and literal != expected_word:
                        note("word-literal", where, f"{key}: {literal!r} -> {expected_word!r}")
                    elif literal in BAD.get(key, set()):
                        note("word-literal", where, f"{key}: {literal!r} -> {FIX.get(key, literal)!r}")


def scan_cache() -> None:
    cache = json.load(open(CACHE, encoding="utf-8"))
    for key, value in cache.items():
        value = str(value or "")
        expected = CACHE_EXACT.get(key)
        if key.startswith("word:") and not expected:
            expected = FROM_SURFACE.get(surface(key[5:]), "")
        if key.startswith("line:") and not expected:
            expected = FROM_LINE.get(key[5:], LINE_EXACT.get(key[5:], ""))
        if expected and value != expected:
            note("cache-exact", CACHE, f"{key}: {value!r} -> {expected!r}")
            continue
        if key.startswith("word:"):
            word_key = surface(key[5:])
            if value in BAD.get(word_key, set()):
                note("cache-word", CACHE, f"{key}: {value!r} -> {FIX.get(word_key, value)!r}")
        elif key.startswith("line:"):
            for token in line_tokens(value):
                note("cache-line", CACHE, f"{key}: {token!r} -> {LINE_TOKENS[token]!r}")


def main() -> None:
    scan_acts()
    scan_cache()
    for kind, where, detail in issues:
        print(f"{kind}\t{where}\t{detail}")
    counts: dict[str, int] = {}
    for kind, _, _ in issues:
        counts[kind] = counts.get(kind, 0) + 1
    print("\n" + ", ".join(f"{k}: {v}" for k, v in sorted(counts.items())) or "no issues")
    print(f"TOTAL: {len(issues)}")


if __name__ == "__main__":
    main()
