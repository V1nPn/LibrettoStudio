"""IPA-транскрипція: WikiPron (якщо є) та espeak-ng."""

from __future__ import annotations

import re
import shutil
import subprocess
from pathlib import Path

from paths import CACHE_DIR

from .common import has_letters, surface_key

ESPEAK_VOICES = {
    "fr": "fr",
    "it": "it",
    "de": "de",
    "en": "en-us",
    "es": "es",
}

WIKIPRON_DIR = CACHE_DIR / "wikipron"


def _format_ipa(value: str) -> str:
    value = (value or "").strip()
    value = value.strip("/[]")
    value = re.sub(r"\s+", "", value)
    value = value.strip("-")
    if not value:
        return ""
    return f"[{value}]"


class PhoneticTranscriber:
    def __init__(self, lang: str = "fr", wikipron_path: Path | None = None) -> None:
        self.lang = (lang or "fr").split("-")[0].lower()
        self.voice = ESPEAK_VOICES.get(self.lang, self.lang)
        self.espeak = shutil.which("espeak-ng") or shutil.which("espeak")
        self.wikipron_path = wikipron_path or (WIKIPRON_DIR / f"{self.lang}.tsv")
        self.wikipron: dict[str, list[str]] = {}
        self._load_wikipron()
        self.errors: list[str] = []

    def _load_wikipron(self) -> None:
        path = self.wikipron_path
        if not path or not path.exists():
            return
        try:
            with path.open(encoding="utf-8") as handle:
                for raw in handle:
                    if not raw.strip() or raw.startswith("#"):
                        continue
                    parts = raw.rstrip("\n").split("\t")
                    if len(parts) < 2:
                        parts = raw.rstrip("\n").split(",")
                    if len(parts) < 2:
                        continue
                    headword, ipa = parts[0].strip(), parts[1].strip()
                    key = surface_key(headword)
                    if not key or not ipa or ipa.lower() in {"ipa", "pronunciation"}:
                        continue
                    self.wikipron.setdefault(key, []).append(_format_ipa(ipa))
        except OSError:
            return

    @property
    def available(self) -> bool:
        return bool(self.wikipron) or self.espeak is not None

    def _espeak_ipa(self, word: str) -> str:
        if not self.espeak:
            return ""
        command = [self.espeak, "-q", "--ipa", "-v", self.voice, word]
        try:
            result = subprocess.run(command, capture_output=True, text=True, timeout=10)
        except (OSError, subprocess.TimeoutExpired) as exc:  # noqa: BLE001
            self.errors.append(str(exc))
            return ""
        if result.returncode != 0:
            self.errors.append(result.stderr.strip())
            return ""
        first = (result.stdout or "").strip().splitlines()
        if not first:
            return ""
        # Прибираємо позначки на кшталт (fr) та зайві пробіли.
        value = re.sub(r"\([^)]*\)", "", first[0])
        return _format_ipa(value)

    def transcribe(self, word: str) -> str:
        key = surface_key(word)
        if not key:
            return ""
        if key in self.wikipron:
            return self.wikipron[key][0]
        if not has_letters(key):
            return ""
        return self._espeak_ipa(key)
