"""Спільні утиліти для збагачення лібрето."""

from __future__ import annotations

import json
import re
import unicodedata
from pathlib import Path
from typing import Any

from paths import BACKUPS_DIR

PUNCT_CHARS = "«»„“”\"'()[]{}…—–-.,;:!?¿¡’‘ʼ`´"

APOSTROPHES = "'’‘ʼ`´"


def clean_word(token: str) -> str:
    """Прибирає пунктуацію з країв слова, зберігаючи апострофи всередині."""
    value = (token or "").strip()
    value = value.strip(PUNCT_CHARS)
    return value.strip()


def normalize(value: str) -> str:
    """Нормалізує текст для пошуку/ключів: без діакритики, нижній регістр."""
    value = unicodedata.normalize("NFKD", value or "")
    value = "".join(ch for ch in value if not unicodedata.combining(ch))
    value = value.replace("œ", "oe").replace("æ", "ae")
    value = value.replace("’", "'").replace("‘", "'").replace("ʼ", "'").replace("`", "'").replace("´", "'")
    value = re.sub(r"\s+", " ", value)
    return value.strip().lower()


def word_key(token: str) -> str:
    """Ключ без діакритики — лише для пошуку та звітів."""
    return normalize(clean_word(token))


def surface_key(token: str) -> str:
    """Ключ із діакритикою: a/à та ou/où мають різні переклади."""
    value = clean_word(token).lower()
    value = (
        value.replace("’", "'")
        .replace("‘", "'")
        .replace("ʼ", "'")
        .replace("`", "'")
        .replace("´", "'")
    )
    return re.sub(r"\s+", " ", value).strip()


def has_letters(value: str) -> bool:
    return bool(re.search(r"[A-Za-zÀ-ÖØ-öø-ÿŒœÆæ]", value or ""))


def slugify(value: str) -> str:
    value = unicodedata.normalize("NFKD", value or "")
    value = "".join(ch for ch in value if not unicodedata.combining(ch))
    value = value.replace("œ", "oe").replace("æ", "ae")
    value = value.lower()
    value = re.sub(r"[^a-z0-9]+", "-", value)
    return value.strip("-") or "word"


def read_json(path: Path, fallback: Any = None) -> Any:
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except FileNotFoundError:
        return fallback


def write_json(path: Path, value: Any) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_suffix(path.suffix + ".tmp")
    tmp.write_text(json.dumps(value, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    tmp.replace(path)


def backup_files(paths: list[Path], root: Path, label: str) -> Path | None:
    from datetime import datetime

    if not paths:
        return None
    stamp = datetime.now().strftime("%Y%m%d-%H%M%S")
    target = BACKUPS_DIR / f"{label}-{stamp}"
    target.mkdir(parents=True, exist_ok=True)
    for path in paths:
        if path.exists():
            rel = path.relative_to(root)
            dest = target / rel
            dest.parent.mkdir(parents=True, exist_ok=True)
            dest.write_bytes(path.read_bytes())
    return target
