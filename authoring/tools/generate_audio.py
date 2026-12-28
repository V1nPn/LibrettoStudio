#!/usr/bin/env python3
"""
Підготовка аудіокешу для Libretto Studio.

Кеш спільний для всіх опер і ключується мовою та нормалізованою словоформою:

    data/audio/manifest.json
    data/audio/<lang>/<slug>.mp3
    data/audio/arias/<opera-id>/<aria-id>.mp3

Приклади:

    # Перенести наявні файли у нову структуру (з backup)
    python3 authoring/tools/generate_audio.py --migrate

    # Показати, скільки слів ще без аудіо
    python3 authoring/tools/generate_audio.py --opera gounod-faust --dry-run --limit 0

    # Згенерувати 120 відсутніх слів локальним macOS say
    python3 authoring/tools/generate_audio.py --opera gounod-faust --limit 120

    # Спробувати точні записи Wikimedia Commons, потім локальний синтез
    python3 authoring/tools/generate_audio.py --opera gounod-faust --limit 120 --allow-network

    # Лише пошук у відкритих джерелах, без синтезу
    python3 authoring/tools/generate_audio.py --opera gounod-faust --allow-network --lookup-only

Повторні запити для слів зі статусом ready або not_found не виконуються.
Для повторної перевірки not_found використовуйте --retry-missing.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import re
import shutil
import subprocess
import sys
import tempfile
import time
import unicodedata
import urllib.parse
import urllib.request
from datetime import datetime
from pathlib import Path
from typing import Any

from libretto_enrich.common import backup_files, clean_word, has_letters, read_json, slugify, write_json
from paths import BACKUPS_DIR, REPO_ROOT, RUNTIME_DATA  # noqa: E402

ROOT = REPO_ROOT
DATA_DIR = RUNTIME_DATA
CATALOG_PATH = DATA_DIR / "catalog.json"
AUDIO_DIR = DATA_DIR / "audio"
MANIFEST_PATH = AUDIO_DIR / "manifest.json"

DEFAULT_VOICES = {
    "fr": "Jacques",
    "it": "Alice",
    "de": "Anna",
    "en": "Samantha",
}

EDGE_VOICES = {
    "fr": "fr-FR-HenriNeural",
    "it": "it-IT-DiegoNeural",
    "de": "de-DE-ConradNeural",
    "en": "en-US-GuyNeural",
}

WIKIMEDIA_PREFIXES = {
    "fr": ("Fr", "fr"),
    "it": ("It", "it"),
    "de": ("De", "de"),
    "en": ("En", "en"),
}

WIKIMEDIA_API = "https://commons.wikimedia.org/w/api.php"
USER_AGENT = "LibrettoStudioAudio/1.0 (local educational project; contact: local)"
APOSTROPHES = "’‘ʼ`´"


def now_iso() -> str:
    return datetime.now().isoformat(timespec="seconds")


def audio_key(token: str) -> str:
    """Ключ кешу: зберігає діакритику, уніфікує апострофи та регістр."""
    value = unicodedata.normalize("NFC", token or "")
    for char in APOSTROPHES:
        value = value.replace(char, "'")
    return re.sub(r"\s+", " ", value).strip().lower()


def normalize_for_match(value: str) -> str:
    value = unicodedata.normalize("NFKD", value or "")
    value = "".join(ch for ch in value if not unicodedata.combining(ch))
    value = value.replace("œ", "oe").replace("æ", "ae")
    for char in APOSTROPHES:
        value = value.replace(char, "'")
    return re.sub(r"\s+", " ", value).strip().lower()


def load_catalog() -> dict[str, Any]:
    catalog = read_json(CATALOG_PATH)
    if not isinstance(catalog, dict) or not catalog.get("operas"):
        raise SystemExit("Не знайдено data/catalog.json з операми.")
    return catalog


def find_opera(catalog: dict[str, Any], opera_id: str) -> dict[str, Any]:
    for opera in catalog["operas"]:
        if opera.get("id") == opera_id:
            return opera
    raise SystemExit(f"Оперу «{opera_id}» не знайдено в каталозі.")


def load_acts(opera: dict[str, Any]) -> list[dict[str, Any]]:
    acts = []
    for act_meta in opera.get("acts", []):
        file_value = act_meta.get("file")
        if not file_value:
            continue
        path = ROOT / file_value.lstrip("./")
        act = read_json(path)
        if isinstance(act, dict):
            acts.append(act)
    return acts


def language_prefix(opera: dict[str, Any]) -> str:
    return (opera.get("audioLang") or opera.get("speechLang") or "fr").split("-")[0].lower()


def load_manifest() -> dict[str, Any]:
    manifest = read_json(MANIFEST_PATH)
    if isinstance(manifest, dict):
        manifest.setdefault("schemaVersion", 1)
        manifest.setdefault("languages", {})
        manifest.setdefault("arias", {})
        return manifest
    return {"schemaVersion": 1, "updatedAt": now_iso(), "languages": {}, "arias": {}}


def ensure_language(manifest: dict[str, Any], lang: str, speech_lang: str = "") -> dict[str, Any]:
    languages = manifest.setdefault("languages", {})
    section = languages.setdefault(lang, {"speechLang": speech_lang or "", "words": {}})
    section.setdefault("words", {})
    if speech_lang:
        section["speechLang"] = speech_lang
    return section


def save_manifest(manifest: dict[str, Any]) -> None:
    manifest["updatedAt"] = now_iso()
    write_json(MANIFEST_PATH, manifest)


def word_entries(manifest: dict[str, Any], lang: str) -> dict[str, Any]:
    return ensure_language(manifest, lang).setdefault("words", {})


def collect_words(acts: list[dict[str, Any]], act_filter: int | None = None) -> list[dict[str, str]]:
    words: dict[str, dict[str, str]] = {}
    for act in acts:
        if act_filter is not None and act.get("actIndex") != act_filter:
            continue
        for scene in act.get("scenes", []):
            for line in scene.get("lines", []):
                for word in line.get("words", []):
                    text = clean_word(word.get("text", ""))
                    if not has_letters(text):
                        continue
                    key = audio_key(text)
                    if key not in words:
                        words[key] = {"key": key, "text": text}
    return list(words.values())


def collect_aria_text(acts: list[dict[str, Any]], aria: dict[str, Any]) -> tuple[str, list[dict[str, str]]]:
    start_text = normalize_for_match(aria.get("startText", ""))
    end_text = normalize_for_match(aria.get("endText", ""))
    role = aria.get("role", "")
    for act in acts:
        for scene in act.get("scenes", []):
            lines = scene.get("lines", [])
            start_idx = None
            for idx, line in enumerate(lines):
                if start_text and start_text in normalize_for_match(line.get("sourceText", "")):
                    start_idx = idx
                    break
            if start_idx is None:
                continue
            end_idx = start_idx
            for idx in range(start_idx, len(lines)):
                line = lines[idx]
                roles = line.get("roles") or []
                if role in roles or not roles:
                    end_idx = idx
                if end_text and end_text in normalize_for_match(line.get("sourceText", "")):
                    end_idx = idx
                    break
            aria_lines = [line for line in lines[start_idx:end_idx + 1] if role in (line.get("roles") or [])]
            if not aria_lines:
                continue
            text = " ".join(line.get("sourceText", "").strip() for line in aria_lines)
            words = []
            seen = set()
            for line in aria_lines:
                for word in line.get("words", []):
                    surface = clean_word(word.get("text", ""))
                    if not has_letters(surface):
                        continue
                    key = audio_key(surface)
                    if key in seen:
                        continue
                    seen.add(key)
                    words.append({"key": key, "text": surface})
            return text, words
    return "", []


def run(command: list[str], timeout: int = 180) -> None:
    result = subprocess.run(command, capture_output=True, text=True, timeout=timeout)
    if result.returncode != 0:
        raise RuntimeError(
            f"Команда завершилася з кодом {result.returncode}: {' '.join(command)}\n"
            f"{result.stderr.strip()}"
        )


def synthesize_say(text: str, voice: str, rate: int, output: Path) -> None:
    if shutil.which("say") is None:
        raise RuntimeError("macOS `say` не знайдено.")
    if shutil.which("ffmpeg") is None:
        raise RuntimeError("ffmpeg не знайдено. Встановіть: brew install ffmpeg")
    output.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory() as tmp:
        aiff = Path(tmp) / "speech.aiff"
        run(["say", "-v", voice, "-r", str(rate), "-o", str(aiff), text])
        if not aiff.exists() or aiff.stat().st_size == 0:
            raise RuntimeError("`say` не створив аудіофайл.")
        run([
            "ffmpeg", "-y", "-loglevel", "error", "-i", str(aiff),
            "-codec:a", "libmp3lame", "-b:a", "96k", "-ac", "1", str(output)
        ])


def synthesize_edge(text: str, voice: str, output: Path) -> None:
    if shutil.which("edge-tts") is None:
        raise RuntimeError("edge-tts не знайдено. Встановіть: pip install edge-tts")
    output.parent.mkdir(parents=True, exist_ok=True)
    run(["edge-tts", "--voice", voice, "--text", text, "--write-media", str(output)])


def resolve_engine(requested: str) -> str:
    if requested == "edge":
        return "edge"
    if requested == "say":
        return "say"
    if shutil.which("say") and shutil.which("ffmpeg"):
        return "say"
    if shutil.which("edge-tts"):
        return "edge"
    return ""


def synthesize(text: str, engine: str, lang: str, voice: str | None, rate: int, output: Path) -> str:
    if engine == "edge":
        edge_voice = voice or EDGE_VOICES.get(lang, EDGE_VOICES["fr"])
        synthesize_edge(text, edge_voice, output)
        return f"edge:{edge_voice}"
    say_voice = voice or DEFAULT_VOICES.get(lang, "Jacques")
    synthesize_say(text, say_voice, rate, output)
    return f"say:{say_voice}"


def strip_html(value: str) -> str:
    return re.sub(r"<[^>]+>", "", value or "").strip()


def wikimedia_lookup(lang: str, text: str, timeout: int, pause: float) -> dict[str, Any] | None:
    """Точний збіг файлу на Commons: File:Fr-<word>.ogg тощо, без fuzzy-пошуку."""
    prefixes = WIKIMEDIA_PREFIXES.get(lang)
    if not prefixes:
        return None
    safe = text.replace(" ", "_")
    titles = []
    for prefix in prefixes:
        for extension in ("ogg", "oga", "wav", "flac", "mp3"):
            titles.append(f"File:{prefix}-{safe}.{extension}")
    params = urllib.parse.urlencode({
        "action": "query",
        "format": "json",
        "formatversion": "2",
        "prop": "imageinfo",
        "iiprop": "url|extmetadata",
        "titles": "|".join(titles),
    })
    request = urllib.request.Request(
        f"{WIKIMEDIA_API}?{params}",
        headers={"User-Agent": USER_AGENT},
    )
    try:
        with urllib.request.urlopen(request, timeout=timeout) as response:
            payload = json.loads(response.read().decode("utf-8", "replace"))
    except Exception as error:  # noqa: BLE001 - мережеві збої не мають валити весь пакет
        print(f"    ! Wikimedia: {error}")
        time.sleep(pause)
        return None
    time.sleep(pause)

    pages = payload.get("query", {}).get("pages", [])
    if isinstance(pages, dict):
        pages = list(pages.values())
    for page in pages:
        image_info = (page.get("imageinfo") or [])
        if not image_info:
            continue
        info = image_info[0]
        url = info.get("url")
        if not url:
            continue
        metadata = info.get("extmetadata") or {}
        license_value = strip_html((metadata.get("LicenseShortName") or {}).get("value", ""))
        return {
            "url": url,
            "sourceUrl": info.get("descriptionurl") or url,
            "license": license_value or None,
        }
    return None


def download_and_transcode(url: str, output: Path, timeout: int) -> None:
    output.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory() as tmp:
        source = Path(tmp) / "source"
        request = urllib.request.Request(url, headers={"User-Agent": USER_AGENT})
        with urllib.request.urlopen(request, timeout=timeout) as response:
            length = int(response.headers.get("Content-Length") or 0)
            if length and length > 8 * 1024 * 1024:
                raise RuntimeError("файл завеликий (> 8 МБ)")
            with source.open("wb") as handle:
                total = 0
                while True:
                    chunk = response.read(65536)
                    if not chunk:
                        break
                    total += len(chunk)
                    if total > 8 * 1024 * 1024:
                        raise RuntimeError("файл завеликий (> 8 МБ)")
                    handle.write(chunk)
        if source.stat().st_size == 0:
            raise RuntimeError("порожній файл")
        if shutil.which("ffmpeg") is None:
            if source.suffix.lower() == ".mp3":
                shutil.move(source, output)
                return
            raise RuntimeError("ffmpeg не знайдено для конвертації запису.")
        run([
            "ffmpeg", "-y", "-loglevel", "error", "-i", str(source),
            "-codec:a", "libmp3lame", "-b:a", "96k", "-ac", "1", str(output)
        ])


def assign_word_path(manifest: dict[str, Any], lang: str, key: str, existing_file: str = "") -> str:
    if existing_file:
        return existing_file
    entries = word_entries(manifest, lang)
    used = {
        entry.get("file"): entry_key
        for entry_key, entry in entries.items()
        if isinstance(entry, dict) and entry.get("file")
    }
    base = slugify(key) or "word"
    candidate = f"{lang}/{base}.mp3"
    if candidate not in used or used[candidate] == key:
        return candidate
    suffix = hashlib.sha1(key.encode("utf-8")).hexdigest()[:6]
    candidate = f"{lang}/{base}-{suffix}.mp3"
    counter = 2
    while candidate in used and used[candidate] != key:
        candidate = f"{lang}/{base}-{suffix}-{counter}.mp3"
        counter += 1
    return candidate


def is_usable(entry: Any) -> bool:
    if not isinstance(entry, dict) or entry.get("status") != "ready" or not entry.get("file"):
        return False
    path = AUDIO_DIR / entry["file"]
    return path.exists() and path.stat().st_size > 0


def process_word(
    manifest: dict[str, Any],
    lang: str,
    speech_lang: str,
    word: dict[str, str],
    args: argparse.Namespace,
    engine: str,
    counters: dict[str, int],
) -> None:
    section = ensure_language(manifest, lang, speech_lang)
    entries = section["words"]
    key = word["key"]
    text = word["text"]
    existing = entries.get(key) if isinstance(entries.get(key), dict) else {}

    if is_usable(existing) and not args.force:
        counters["skipped_ready"] += 1
        return
    if existing.get("status") == "not_found" and not args.retry_missing:
        counters["skipped_not_found"] += 1
        return

    existing_file = existing.get("file", "") if existing.get("file") and (AUDIO_DIR / existing["file"]).exists() else ""
    relative_file = assign_word_path(manifest, lang, key, existing_file)
    output = AUDIO_DIR / relative_file
    entry: dict[str, Any] = {
        "status": "ready",
        "text": text,
        "file": relative_file,
        "source": existing.get("source") or "",
        "sourceUrl": existing.get("sourceUrl") or None,
        "license": existing.get("license") or None,
        "updatedAt": now_iso(),
    }

    ready = False
    if args.allow_network:
        found = wikimedia_lookup(lang, text, args.network_timeout, args.network_pause)
        if found:
            try:
                download_and_transcode(found["url"], output, args.network_timeout)
                entry["source"] = "wikimedia"
                entry["sourceUrl"] = found["sourceUrl"]
                entry["license"] = found["license"]
                ready = True
                counters["fetched"] += 1
                print(f"    ✓ {text!r} ← Wikimedia")
            except Exception as error:  # noqa: BLE001
                print(f"    ! {text!r}: не вдалося завантажити запис ({error})")
                if output.exists() and output.stat().st_size == 0:
                    output.unlink()

    if not ready and not args.lookup_only and engine:
        try:
            entry["source"] = synthesize(text, engine, lang, args.voice, args.rate, output)
            entry["sourceUrl"] = None
            entry["license"] = None
            ready = True
            counters["generated"] += 1
            print(f"    ✓ {text!r} ← {entry['source']}")
        except Exception as error:  # noqa: BLE001
            print(f"    ! {text!r}: синтез не вдався ({error})")
            counters["errors"] += 1
            return

    if not ready:
        if existing.get("status") == "ready" and is_usable(existing):
            return
        entries[key] = {
            "status": "not_found",
            "text": text,
            "source": "network" if args.allow_network else "none",
            "updatedAt": now_iso(),
        }
        counters["not_found"] += 1
        print(f"    – {text!r}: не знайдено")
        return

    entries[key] = entry
    counters["ready"] += 1


def ensure_aria(
    manifest: dict[str, Any],
    opera: dict[str, Any],
    aria: dict[str, Any],
    acts: list[dict[str, Any]],
    args: argparse.Namespace,
    engine: str,
    counters: dict[str, int],
) -> None:
    opera_id = opera["id"]
    aria_id = aria["id"]
    bucket = manifest.setdefault("arias", {}).setdefault(opera_id, {})
    existing = bucket.get(aria_id) if isinstance(bucket.get(aria_id), dict) else {}
    if is_usable(existing) and not args.force:
        counters["skipped_ready"] += 1
        return
    text, _ = collect_aria_text(acts, aria)
    if not text:
        print(f"    ! Арія {aria_id}: не знайдено текст")
        counters["errors"] += 1
        return
    relative_file = existing.get("file") or f"arias/{opera_id}/{aria_id}.mp3"
    output = AUDIO_DIR / relative_file
    try:
        source = synthesize(text, engine, language_prefix(opera), args.voice, max(110, args.rate - 15), output)
    except Exception as error:  # noqa: BLE001
        print(f"    ! Арія {aria_id}: синтез не вдався ({error})")
        counters["errors"] += 1
        return
    bucket[aria_id] = {
        "status": "ready",
        "title": aria.get("title", aria_id),
        "file": relative_file,
        "source": source,
        "sourceUrl": None,
        "license": None,
        "updatedAt": now_iso(),
    }
    counters["generated"] += 1
    print(f"    ✓ Арія {aria_id} ← {source}")


def migrate_layout(args: argparse.Namespace) -> None:
    old_manifests = [
        path for path in AUDIO_DIR.glob("*/manifest.json")
        if path.parent != AUDIO_DIR and path.is_file()
    ]
    if not old_manifests:
        print("Старих маніфестів для міграції не знайдено.")
        return

    stamp = datetime.now().strftime("%Y%m%d-%H%M%S")
    backup_dir = BACKUPS_DIR / f"audio-migrate-{stamp}" / "audio"
    print(f"Backup: {backup_dir}")
    if not args.dry_run:
        backup_dir.parent.mkdir(parents=True, exist_ok=True)
        shutil.copytree(AUDIO_DIR, backup_dir, dirs_exist_ok=True)

    manifest = {"schemaVersion": 1, "updatedAt": now_iso(), "languages": {}, "arias": {}}
    moved = 0
    merged = 0
    missing = 0
    for old_path in sorted(old_manifests):
        data = read_json(old_path, {}) or {}
        opera_id = data.get("operaId") or old_path.parent.name
        lang = (data.get("language") or "").lower() or "fr"
        speech_lang = data.get("speechLang") or ""
        section = ensure_language(manifest, lang, speech_lang)
        entries = section["words"]
        updated_at = data.get("generatedAt") or now_iso()

        for old_key, old_entry in (data.get("words") or {}).items():
            if not isinstance(old_entry, dict) or not old_entry.get("file"):
                continue
            source_path = old_path.parent / old_entry["file"]
            if not source_path.exists() or source_path.stat().st_size == 0:
                print(f"  ! немає файлу: {source_path}")
                missing += 1
                continue
            text = old_entry.get("text") or old_key
            key = audio_key(text)
            if key in entries:
                merged += 1
                continue
            relative_file = assign_word_path(manifest, lang, key)
            destination = AUDIO_DIR / relative_file
            print(f"  word  {text!r}: {source_path.relative_to(AUDIO_DIR)} → {relative_file}")
            if not args.dry_run:
                destination.parent.mkdir(parents=True, exist_ok=True)
                shutil.move(str(source_path), str(destination))
            entries[key] = {
                "status": "ready",
                "text": text,
                "file": relative_file,
                "source": old_entry.get("voice") or "",
                "sourceUrl": None,
                "license": None,
                "updatedAt": updated_at,
            }
            moved += 1

        for aria_id, old_entry in (data.get("arias") or {}).items():
            if not isinstance(old_entry, dict) or not old_entry.get("file"):
                continue
            source_path = old_path.parent / old_entry["file"]
            if not source_path.exists() or source_path.stat().st_size == 0:
                print(f"  ! немає файлу арії: {source_path}")
                missing += 1
                continue
            relative_file = f"arias/{opera_id}/{aria_id}.mp3"
            destination = AUDIO_DIR / relative_file
            print(f"  aria  {aria_id}: {source_path.relative_to(AUDIO_DIR)} → {relative_file}")
            if not args.dry_run:
                destination.parent.mkdir(parents=True, exist_ok=True)
                shutil.move(str(source_path), str(destination))
            manifest["arias"].setdefault(opera_id, {})[aria_id] = {
                "status": "ready",
                "title": old_entry.get("title") or aria_id,
                "file": relative_file,
                "source": old_entry.get("voice") or "",
                "sourceUrl": None,
                "license": None,
                "updatedAt": updated_at,
            }
            moved += 1

    if not args.dry_run:
        save_manifest(manifest)
        for old_path in old_manifests:
            shutil.rmtree(old_path.parent, ignore_errors=True)
        for junk in AUDIO_DIR.rglob(".DS_Store"):
            junk.unlink(missing_ok=True)
    print(f"Міграція: {moved} файлів, {merged} дублікатів об’єднано, {missing} відсутніх.")
    if args.dry_run:
        print("Dry-run: зміни не записано.")


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Готує спільний аудіокеш Libretto Studio")
    parser.add_argument("--opera", help="ID опери з data/catalog.json")
    parser.add_argument("--all", action="store_true", help="Усі опери каталогу")
    parser.add_argument("--act", type=int, help="Лише вказана дія")
    parser.add_argument("--aria", help="ID арії з opera.arias")
    parser.add_argument("--words-from-aria", action="store_true", help="Брати слова лише з вказаної арії")
    parser.add_argument("--aria-audio", action="store_true", help="Згенерувати повне аудіо арії")
    parser.add_argument("--limit", type=int, default=40, help="Максимум нових слів (0 = без ліміту)")
    parser.add_argument("--engine", choices=["auto", "say", "edge"], default="auto")
    parser.add_argument("--voice", help="Назва голосу say або edge-tts")
    parser.add_argument("--rate", type=int, default=140, help="Швидкість say, слів за хвилину")
    parser.add_argument("--force", action="store_true", help="Перезаписати наявні ready-записи")
    parser.add_argument("--retry-missing", action="store_true", help="Повторити слова зі статусом not_found")
    parser.add_argument("--allow-network", action="store_true", help="Шукати точні записи Wikimedia Commons")
    parser.add_argument("--lookup-only", action="store_true", help="Не синтезувати локально, лише шукати в мережі")
    parser.add_argument("--network-timeout", type=int, default=15, help="Таймаут мережевих запитів, секунд")
    parser.add_argument("--network-pause", type=float, default=0.7, help="Пауза між мережевими запитами, секунд")
    parser.add_argument("--migrate", action="store_true", help="Перенести старі per-opera файли у спільний кеш")
    parser.add_argument("--dry-run", action="store_true", help="Показати план без змін")
    args = parser.parse_args(argv)

    if not args.migrate and not args.opera and not args.all:
        parser.error("Вкажіть --opera, --all або --migrate.")
    if args.opera and args.all:
        parser.error("--opera і --all не можна поєднувати.")
    if args.words_from_aria and not args.aria:
        parser.error("--words-from-aria потребує --aria.")
    if args.lookup_only and not args.allow_network:
        parser.error("--lookup-only потребує --allow-network.")

    if args.migrate:
        migrate_layout(args)
        if not args.opera and not args.all:
            return 0
        if args.dry_run:
            return 0

    if not MANIFEST_PATH.exists():
        raise SystemExit("Немає data/audio/manifest.json. Спочатку виконайте --migrate.")

    catalog = load_catalog()
    operas = catalog["operas"] if args.all else [find_opera(catalog, args.opera)]
    engine = resolve_engine(args.engine)
    if args.engine == "say" and engine != "say":
        raise SystemExit("Не знайдено macOS `say` або ffmpeg.")
    if args.engine == "edge" and engine != "edge":
        raise SystemExit("Не знайдено edge-tts.")
    if not engine and not args.lookup_only:
        print("Увага: локальний синтез недоступний — усі промахи стануть not_found.")

    manifest = load_manifest()
    if not args.dry_run:
        backup_files([MANIFEST_PATH], ROOT, "audio-manifest")

    counters = {
        "selected": 0,
        "skipped_ready": 0,
        "skipped_not_found": 0,
        "ready": 0,
        "generated": 0,
        "fetched": 0,
        "not_found": 0,
        "errors": 0,
    }
    candidates: list[tuple[dict[str, Any], dict[str, str], dict[str, Any]]] = []
    seen: set[tuple[str, str]] = set()
    aria_targets: list[tuple[dict[str, Any], dict[str, Any], list[dict[str, Any]]]] = []

    for opera in operas:
        acts = load_acts(opera)
        if not acts:
            print(f"! Не знайдено файлів дій для {opera['id']}")
            continue
        lang = language_prefix(opera)
        speech_lang = opera.get("speechLang", "")
        section = ensure_language(manifest, lang, speech_lang)

        if args.aria:
            aria = next((item for item in opera.get("arias", []) if item.get("id") == args.aria), None)
            if aria is None:
                raise SystemExit(f"Арію «{args.aria}» не знайдено в {opera['id']}.")
            if args.aria_audio:
                aria_targets.append((opera, aria, acts))
            if args.words_from_aria:
                _, words = collect_aria_text(acts, aria)
            else:
                words = collect_words(acts, args.act)
        else:
            words = collect_words(acts, args.act)

        for word in words:
            key = word["key"]
            if (lang, key) in seen:
                continue
            seen.add((lang, key))
            counters["selected"] += 1
            entry = section["words"].get(key)
            if is_usable(entry) and not args.force:
                counters["skipped_ready"] += 1
                continue
            if isinstance(entry, dict) and entry.get("status") == "not_found" and not args.retry_missing:
                counters["skipped_not_found"] += 1
                continue
            candidates.append((opera, word, {"lang": lang, "speechLang": speech_lang}))

    if args.limit and args.limit > 0:
        candidates = candidates[:args.limit]

    print(f"Опер: {len(operas)}; унікальних словоформ: {counters['selected']}")
    print(f"Готово в кеші: {counters['skipped_ready']}; not_found пропущено: {counters['skipped_not_found']}")
    print(f"У роботі: {len(candidates)}; двигун: {engine or '—'}; мережа: {'так' if args.allow_network else 'ні'}")
    if args.dry_run:
        for opera, word, meta in candidates[:30]:
            print(f"  [new] {meta['lang']}: {word['text']!r}")
        if len(candidates) > 30:
            print(f"  … ще {len(candidates) - 30}")
        print("Dry-run: зміни не записано.")
        return 0

    for index, (opera, word, meta) in enumerate(candidates, 1):
        lang = meta["lang"]
        print(f"[{index}/{len(candidates)}] {lang} {word['text']!r}")
        process_word(manifest, lang, meta["speechLang"], word, args, engine, counters)
        if index % 20 == 0:
            save_manifest(manifest)

    for opera, aria, acts in aria_targets:
        ensure_aria(manifest, opera, aria, acts, args, engine, counters)

    save_manifest(manifest)
    print(
        "Підсумок: "
        f"ready +{counters['ready']}, "
        f"say/edge +{counters['generated']}, "
        f"Wikimedia +{counters['fetched']}, "
        f"not_found +{counters['not_found']}, "
        f"помилок {counters['errors']}"
    )
    print(f"Маніфест: {MANIFEST_PATH.relative_to(ROOT)}")
    return 1 if counters["errors"] else 0


if __name__ == "__main__":
    raise SystemExit(main())
