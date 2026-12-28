#!/usr/bin/env python3
"""Переклад ремарок (stageDirection) українською.

Куровані переклади зберігаються в authoring/data/i18n/stage-directions-uk.json.
Невідомі ремарки можна перекласти локальним NLLB (кеш у
authoring/data/cache/enrich/stage-directions/). Переклад записується в поле
stageDirectionUk кожного рядка; оригінальний stageDirection не змінюється.

Приклади:
    python3 authoring/tools/translate_stage_directions.py --review
    python3 authoring/tools/translate_stage_directions.py --opera gounod-faust
    python3 authoring/tools/translate_stage_directions.py --backend none
"""

from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path

from paths import AUTHORING_DATA, I18N_DIR, REPO_ROOT, RUNTIME_DATA  # noqa: E402

ROOT = REPO_ROOT
sys.path.insert(0, str(Path(__file__).resolve().parent))

from libretto_enrich.common import backup_files, read_json, write_json  # noqa: E402
from libretto_enrich.pipeline import LANGUAGE_CODES  # noqa: E402
from libretto_enrich.translate import TranslatorUnavailable, get_translator  # noqa: E402

MAP_PATH = I18N_DIR / "stage-directions-uk.json"
CACHE_DIR = AUTHORING_DATA / "cache" / "enrich" / "stage-directions"


def source_language(opera: dict) -> str | None:
    candidates = [
        opera.get("languageOriginal"),
        opera.get("language"),
        opera.get("id"),
    ]
    for value in candidates:
        key = (value or "").strip().lower()
        if key in LANGUAGE_CODES:
            return LANGUAGE_CODES[key]
    # Figaro/Faust і подібні випадки, коли в каталозі лише людська назва.
    joined = " ".join(str(v or "").lower() for v in candidates)
    if "ital" in joined:
        return "it"
    if "fran" in joined:
        return "fr"
    if "german" in joined or "deutsch" in joined:
        return "de"
    return None


def iter_lines(opera: dict, acts: list[dict]):
    for act in acts:
        for scene in act.get("scenes", []):
            for line in scene.get("lines", []):
                yield line


def collect_unique(acts: list[dict]) -> list[str]:
    seen: list[str] = []
    for line in iter_lines({}, acts):
        text = (line.get("stageDirection") or "").strip()
        if text and text not in seen:
            seen.append(text)
    return seen


def translate_missing(texts: list[str], lang: str, backend: str) -> dict[str, str]:
    if not texts:
        return {}
    if backend == "none":
        return {}

    CACHE_DIR.mkdir(parents=True, exist_ok=True)
    cache_path = CACHE_DIR / f"{lang}-uk.json"
    cache = read_json(cache_path, {}) or {}
    missing = [text for text in texts if not (cache.get(text) or "").strip()]
    if not missing:
        return cache

    translator = get_translator(backend, lang, "uk", batch_size=16)
    print(f"  NLLB: перекладаю {len(missing)} ремарок ({lang}→uk)…")
    for start in range(0, len(missing), 16):
        chunk = missing[start : start + 16]
        try:
            values = translator.translate_many(chunk)
        except Exception as exc:  # noqa: BLE001
            print(f"  ! Переклад зупинено: {exc}")
            break
        for text, value in zip(chunk, values):
            value = (value or "").strip()
            if value:
                cache[text] = value
        write_json(cache_path, cache)
        print(f"    … {min(start + 16, len(missing))}/{len(missing)}", flush=True)
    return cache


def main() -> int:
    parser = argparse.ArgumentParser(description="Переклад ремарок лібрето українською.")
    parser.add_argument("--opera", action="append", default=[], help="ID опери (можна кілька разів)")
    parser.add_argument("--all", action="store_true", help="Усі опери з каталогу")
    parser.add_argument("--backend", default="nllb", choices=["nllb", "argos", "mymemory", "none"])
    parser.add_argument("--review", action="store_true", help="Лише показати прогалини, без запису")
    parser.add_argument("--dry-run", action="store_true", help="Не записувати файли")
    parser.add_argument("--force", action="store_true", help="Перезаписати наявні stageDirectionUk")
    args = parser.parse_args()

    catalog = read_json(RUNTIME_DATA / "catalog.json", {}) or {}
    operas = catalog.get("operas", [])
    if not operas:
        print("Не знайдено data/catalog.json або список опер порожній.")
        return 1

    selected_ids = set(args.opera)
    if args.all or not selected_ids:
        selected = operas
    else:
        selected = [op for op in operas if op.get("id") in selected_ids]
        unknown = selected_ids - {op.get("id") for op in selected}
        if unknown:
            print(f"Невідомі опери: {', '.join(sorted(unknown))}")
            return 1

    translations = read_json(MAP_PATH, {}) or {}
    total_applied = 0
    total_missing = 0

    for opera in selected:
        opera_id = opera.get("id")
        lang = source_language(opera)
        if not lang:
            print(f"{opera_id}: не вдалося визначити мову джерела — пропускаю.")
            continue

        # Файли дій беремо з каталогу: камерні твори лежать у data/chamber/<id>/.
        acts = []
        for act_meta in opera.get("acts", []):
            file_value = (act_meta.get("file") or "").strip()
            if not file_value:
                continue
            path = ROOT / file_value.lstrip("./")
            payload = read_json(path, None)
            if payload:
                acts.append((path, payload))

        unique = collect_unique([payload for _, payload in acts])
        curated = translations.get(lang, {})
        missing = [text for text in unique if not (curated.get(text) or "").strip()]

        if args.review:
            print(f"{opera_id} ({lang}): {len(unique)} унікальних, {len(missing)} без перекладу")
            for text in missing:
                print(f"  - {text}")
            total_missing += len(missing)
            continue

        fallback = translate_missing(missing, lang, args.backend) if missing else {}
        unknown = [text for text in missing if not (curated.get(text) or fallback.get(text) or "").strip()]
        if unknown:
            print(f"{opera_id}: без перекладу залишилося {len(unknown)}:")
            for text in unknown:
                print(f"  - {text}")
            total_missing += len(unknown)

        applied = 0
        changed_paths: list[Path] = []
        for path, payload in acts:
            changed = False
            for line in iter_lines(opera, [payload]):
                text = (line.get("stageDirection") or "").strip()
                if not text:
                    line.pop("stageDirectionUk", None)
                    continue
                value = curated.get(text) or fallback.get(text) or ""
                value = value.strip()
                if not value:
                    continue
                if line.get("stageDirectionUk") == value and not args.force:
                    continue
                line["stageDirectionUk"] = value
                applied += 1
                changed = True
            if changed:
                changed_paths.append(path)

        if changed_paths and not args.dry_run:
            backup_dir = backup_files(changed_paths, ROOT, f"stage-directions-{opera_id}")
            if backup_dir:
                print(f"  Резервна копія: {backup_dir.relative_to(ROOT)}")
            for path, payload in acts:
                if path in changed_paths:
                    write_json(path, payload)

        total_applied += applied
        print(f"{opera_id} ({lang}): оновлено рядків — {applied}")

    if args.review:
        print(f"Разом без перекладу: {total_missing}")
    elif not args.dry_run:
        print(f"Разом оновлено рядків: {total_applied}")
    return 0 if total_missing == 0 else 2


if __name__ == "__main__":
    raise SystemExit(main())
