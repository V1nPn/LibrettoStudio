#!/usr/bin/env python3
"""Імпортер камерного вокалу (романси, арії, вокальні цикли).

Камерний твір описується окремим spec.json:

    {
      "work": {
        "id": "schumann-dichterliebe",
        "chamberType": "cycle",
        "titleUk": "Любов поета",
        "titleOriginal": "Dichterliebe",
        ...
        "roles": [{"id": "voice", "name": "Voce", "nameUk": "Голос"}]
      },
      "act": {"actTitle": "Цикл", "actTitleOriginal": "Dichterliebe"},
      "numbers": [
        {
          "title": "Im wunderschönen Monat Mai",
          "titleUk": "У чудовий місяць травень",
          "key": "Fis-moll",
          "lines": [
            {"text": "Im wunderschönen Monat Mai,", "meaning": "У чудовий місяць травень,"}
          ]
        }
      ]
    }

Кожен номер — окрема сцена в одному акті. Для романсу чи арії
достатньо одного номера. Текст зберігається без змін у sourceText.

Приклади:
    python3 authoring/tools/import_chamber.py --spec authoring/data/imports/schumann-dichterliebe/spec.json --dry-run
    python3 authoring/tools/import_chamber.py --spec authoring/data/imports/schumann-dichterliebe/spec.json
    python3 authoring/tools/import_chamber.py --spec ... --force
"""

from __future__ import annotations

import argparse
import json
import re
import sys
from pathlib import Path
from typing import Any

from paths import REPO_ROOT, RUNTIME_DATA  # noqa: E402

ROOT = REPO_ROOT
sys.path.insert(0, str(Path(__file__).resolve().parent))

from libretto_enrich.common import backup_files, read_json, write_json  # noqa: E402

SCHEMA_VERSION = "3.2.0"
CHAMBER_TYPES = {"cycle", "romance", "aria", "scenic-cantata"}
ID_RE = re.compile(r"^[a-z0-9][a-z0-9-]*$")
WORD_CHARS_RE = re.compile(r"[A-Za-zÀ-ÖØ-öø-ÿŒœÆæ]")


class ImportError_(SystemExit):
    """Помилка валідації spec."""


def fail(message: str) -> "None":
    raise ImportError_(f"Помилка: {message}")


def tokenize(text: str) -> list[dict[str, str]]:
    """Токенізація як в import_libretto.py: пунктуація лишається у text."""
    words: list[dict[str, str]] = []
    for token in str(text or "").split():
        core = token.strip("«»„“”\"'()[]{}…—–-.,;:!?¿¡")
        if not core or not WORD_CHARS_RE.search(core):
            continue
        words.append({
            "text": token,
            "ipa": "",
            "literal": "",
            "base": "",
            "pos": "",
            "note": "",
            "fact": "",
        })
    return words


def resolve(path_value: str) -> Path:
    path = Path(path_value)
    return path if path.is_absolute() else ROOT / path


def load_spec(path: Path) -> dict[str, Any]:
    try:
        spec = json.loads(path.read_text(encoding="utf-8"))
    except FileNotFoundError:
        fail(f"не знайдено spec: {path}")
    except json.JSONDecodeError as exc:
        fail(f"некоректний JSON у {path}: {exc}")
    if not isinstance(spec, dict):
        fail("spec мусить бути JSON-об'єктом")
    return spec


def normalize_number(number: str, index: int) -> str:
    value = (number or "").strip()
    return value or f"№ {index}"


def build_payload(spec: dict[str, Any]) -> tuple[dict[str, Any], dict[str, Any], Path]:
    work = spec.get("work")
    if not isinstance(work, dict) or not work:
        fail("немає блоку «work»")

    work_id = str(work.get("id") or "").strip()
    if not ID_RE.match(work_id):
        fail("work.id має містити лише малі латинські літери, цифри та дефіси")

    chamber_type = str(work.get("chamberType") or "").strip()
    if chamber_type not in CHAMBER_TYPES:
        fail(f"work.chamberType має бути одним із: {', '.join(sorted(CHAMBER_TYPES))}")

    title = str(work.get("titleOriginal") or "").strip()
    if not title:
        fail("work.titleOriginal обов'язковий")

    roles = work.get("roles")
    if not isinstance(roles, list) or not roles:
        fail("work.roles має містити хоча б одну роль")
    role_ids: list[str] = []
    for role in roles:
        if not isinstance(role, dict):
            fail("кожна роль мусить бути об'єктом")
        role_id = str(role.get("id") or "").strip()
        if not ID_RE.match(role_id):
            fail(f"некоректний role.id: {role_id!r}")
        if role_id in role_ids:
            fail(f"дубльований role.id: {role_id}")
        role_ids.append(role_id)

    act_spec = spec.get("act") or {}
    if not isinstance(act_spec, dict):
        fail("блок «act» мусить бути об'єктом")
    act_title = str(act_spec.get("actTitle") or "Цикл").strip()
    act_title_original = str(act_spec.get("actTitleOriginal") or title).strip()
    act_index = int(act_spec.get("actIndex") or 1)

    numbers = spec.get("numbers")
    if not isinstance(numbers, list) or not numbers:
        fail("spec.numbers має містити хоча б один номер")

    scenes: list[dict[str, Any]] = []
    used_scene_ids: set[str] = set()
    for index, item in enumerate(numbers, 1):
        if not isinstance(item, dict):
            fail(f"номер {index}: очікується об'єкт")
        scene_id = str(item.get("id") or f"{work_id}-{index:02d}").strip()
        if not ID_RE.match(scene_id):
            fail(f"номер {index}: некоректний id {scene_id!r}")
        if scene_id in used_scene_ids:
            fail(f"дубльований id номера: {scene_id}")
        used_scene_ids.add(scene_id)

        scene_title = str(item.get("title") or "").strip()
        if not scene_title:
            fail(f"номер {index}: title обов'язковий")
        scene_title_uk = str(item.get("titleUk") or "").strip()

        raw_lines = item.get("lines")
        if not isinstance(raw_lines, list) or not raw_lines:
            fail(f"номер {index}: lines не може бути порожнім")

        lines: list[dict[str, Any]] = []
        for line_index, raw in enumerate(raw_lines, 1):
            if isinstance(raw, str):
                line_data = {"text": raw, "meaning": "", "roles": []}
            elif isinstance(raw, dict):
                line_data = raw
            else:
                fail(f"номер {index}, рядок {line_index}: очікується рядок або об'єкт")

            source_text = str(line_data.get("text") or line_data.get("sourceText") or "").strip()
            if not source_text:
                fail(f"номер {index}, рядок {line_index}: порожній текст")

            line_roles = line_data.get("roles") or [role_ids[0]]
            if not isinstance(line_roles, list):
                fail(f"номер {index}, рядок {line_index}: roles має бути списком")
            line_roles = [str(role_id).strip() for role_id in line_roles if str(role_id).strip()]
            unknown = sorted(set(line_roles) - set(role_ids))
            if unknown:
                fail(f"номер {index}, рядок {line_index}: невідомі ролі {unknown}")

            line: dict[str, Any] = {
                "id": str(line_data.get("id") or f"{scene_id}-{line_index:02d}"),
                "num": line_index,
                "roles": line_roles,
                "sourceText": source_text,
                "meaning": str(line_data.get("meaning") or "").strip(),
                "words": tokenize(source_text),
            }
            if line_data.get("stageDirection"):
                line["stageDirection"] = str(line_data["stageDirection"]).strip()
            if line_data.get("stageDirectionUk"):
                line["stageDirectionUk"] = str(line_data["stageDirectionUk"]).strip()
            lines.append(line)

        scene: dict[str, Any] = {
            "id": scene_id,
            "number": normalize_number(str(item.get("number") or ""), index),
            "numberUk": normalize_number(str(item.get("numberUk") or ""), index),
            "title": scene_title,
            "titleUk": scene_title_uk or scene_title,
            "key": str(item.get("key") or "").strip(),
            "keyUk": str(item.get("keyUk") or item.get("key") or "").strip(),
            "tempoNote": str(item.get("tempoNote") or "").strip(),
            "duration": str(item.get("duration") or "").strip(),
            "lines": lines,
        }
        scenes.append(scene)

    act_payload: dict[str, Any] = {
        "workId": work_id,
        "actIndex": act_index,
        "actTitle": act_title,
        "actTitleOriginal": act_title_original,
        "scenes": scenes,
    }

    def scene_role_ids(scene: dict[str, Any]) -> list[str]:
        roles: list[str] = []
        for line in scene.get("lines", []) or []:
            for role_id in line.get("roles", []) or []:
                if role_id and role_id not in roles:
                    roles.append(role_id)
        return roles

    catalog_entry: dict[str, Any] = dict(work)
    catalog_entry.setdefault("kind", "chamber")
    if catalog_entry.get("kind") != "chamber":
        fail("work.kind для камерного твору мусить бути «chamber»")
    catalog_entry["chamberType"] = chamber_type

    act_file = f"./data/chamber/{work_id}/act{act_index}.json"
    catalog_entry["acts"] = [{
        "actIndex": act_index,
        "actTitle": act_title,
        "actTitleOriginal": act_title_original,
        "file": act_file,
        "scenes": [
            {
                "id": scene["id"],
                "number": scene["number"],
                "numberUk": scene["numberUk"],
                "title": scene["title"],
                "titleUk": scene["titleUk"],
                "key": scene["key"],
                "keyUk": scene["keyUk"],
                "tempoNote": scene["tempoNote"],
                "duration": scene["duration"],
                "lineCount": len(scene["lines"]),
                "roles": scene_role_ids(scene),
            }
            for scene in scenes
        ],
    }]

    return catalog_entry, act_payload, ROOT / act_file.lstrip("./")


def summarize(catalog_entry: dict[str, Any], act_payload: dict[str, Any]) -> str:
    scene_count = len(act_payload["scenes"])
    line_count = sum(len(scene["lines"]) for scene in act_payload["scenes"])
    word_count = sum(len(line["words"]) for scene in act_payload["scenes"] for line in scene["lines"])
    return (
        f"{catalog_entry['id']}: {scene_count} номер(ів) · "
        f"{line_count} рядків · {word_count} слів"
    )


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Імпорт камерного вокалу в Libretto Studio")
    parser.add_argument("--spec", required=True, help="Шлях до spec.json")
    parser.add_argument("--dry-run", action="store_true", help="Нічого не записувати")
    parser.add_argument("--force", action="store_true", help="Перезаписати наявний твір")
    parser.add_argument("--validate-only", action="store_true", help="Лише перевірити spec")
    args = parser.parse_args(argv)

    spec_path = resolve(args.spec)
    spec = load_spec(spec_path)
    catalog_entry, act_payload, act_path = build_payload(spec)

    print(f"Твір: {summarize(catalog_entry, act_payload)}")
    print(f"Файл: {act_path.relative_to(ROOT)}")

    if args.validate_only:
        print("Перевірка успішна.")
        return 0

    catalog_path = RUNTIME_DATA / "catalog.json"
    catalog = read_json(catalog_path, None)
    if not isinstance(catalog, dict):
        fail("не знайдено data/catalog.json")

    existing_index = next(
        (index for index, item in enumerate(catalog.get("operas", [])) if item.get("id") == catalog_entry["id"]),
        None,
    )
    if (existing_index is not None or act_path.exists()) and not args.force:
        fail("твір уже існує; додайте --force, щоб перезаписати")

    if args.dry_run:
        print("Dry-run: каталог і файл не змінюються.")
        if existing_index is not None:
            print("  буде оновлено запис у каталозі")
        else:
            print("  буде додано новий запис у каталог")
        return 0

    backup = backup_files(
        [catalog_path, act_path] if act_path.exists() else [catalog_path],
        ROOT,
        f"chamber-{catalog_entry['id']}",
    )
    if backup:
        print(f"Бекап: {backup.relative_to(ROOT)}")

    operas = list(catalog.get("operas", []))
    if existing_index is None:
        operas.append(catalog_entry)
    else:
        operas[existing_index] = catalog_entry

    catalog["schemaVersion"] = SCHEMA_VERSION
    catalog["operas"] = operas

    write_json(act_path, act_payload)
    write_json(catalog_path, catalog)

    print("Готово.")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
