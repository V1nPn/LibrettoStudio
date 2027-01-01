#!/usr/bin/env python3
"""
Універсальний імпортер оперних лібрето для Libretto Studio.

Приклад використання:

    python3 authoring/tools/import_libretto.py fetch  --spec authoring/data/imports/gounod-faust/spec.json
    python3 authoring/tools/import_libretto.py parse  --spec authoring/data/imports/gounod-faust/spec.json
    python3 authoring/tools/import_libretto.py review --spec authoring/data/imports/gounod-faust/spec.json
    python3 authoring/tools/import_libretto.py apply  --spec authoring/data/imports/gounod-faust/spec.json

За замовчуванням `parse` не змінює дані опери: він пише чернетку в
`authoring/data/imports/<operaId>/draft/`. `apply` записує `data/<operaId>/act*.json`
та оновлює `data/catalog.json`, попередньо створюючи бекап.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import re
import shutil
import sys
import unicodedata
import urllib.request
from datetime import datetime
from pathlib import Path
from typing import Any, Iterable

from paths import BACKUPS_DIR, REPO_ROOT, RUNTIME_DATA  # noqa: E402

ROOT = REPO_ROOT
DATA_DIR = RUNTIME_DATA
CATALOG_PATH = DATA_DIR / "catalog.json"
SCHEMA_VERSION = "3.2.0"

ROMAN_VALUES = {
    "I": 1, "II": 2, "III": 3, "IV": 4, "V": 5, "VI": 6, "VII": 7,
    "VIII": 8, "IX": 9, "X": 10, "XI": 11, "XII": 12, "XIII": 13,
    "XIV": 14, "XV": 15, "XVI": 16, "XVII": 17, "XVIII": 18,
    "XIX": 19, "XX": 20,
}
ROMAN_WORDS = {
    "PREMIER": "I", "PREMIERE": "I", "PREMIÈRE": "I",
    "DEUXIEME": "II", "DEUXIÈME": "II",
    "TROISIEME": "III", "TROISIÈME": "III",
    "QUATRIEME": "IV", "QUATRIÈME": "IV",
    "CINQUIEME": "V", "CINQUIÈME": "V",
    "SIXIEME": "VI", "SIXIÈME": "VI",
    "SEPTIEME": "VII", "SEPTIÈME": "VII",
    "HUITIEME": "VIII", "HUITIÈME": "VIII",
    "NEUVIEME": "IX", "NEUVIÈME": "IX",
    "DIXIEME": "X", "DIXIÈME": "X",
    "ONZIEME": "XI", "ONZIÈME": "XI",
    "DOUZIEME": "XII", "DOUZIÈME": "XII",
    "TREIZIEME": "XIII", "TREIZIÈME": "XIII",
    # Italian
    "PRIMO": "I", "PRIMA": "I",
    "SECONDO": "II", "SECONDA": "II",
    "TERZO": "III", "TERZA": "III",
    "QUARTO": "IV", "QUARTA": "IV",
    "QUINTO": "V", "QUINTA": "V",
    "SESTO": "VI", "SESTA": "VI",
    "SETTIMO": "VII", "SETTIMA": "VII",
    "OTTAVO": "VIII", "OTTAVA": "VIII",
    "NONO": "IX", "NONA": "IX",
    "DECIMO": "X", "DECIMA": "X",
    "UNDICESIMO": "XI", "UNDICESIMA": "XI",
    "DODICESIMO": "XII", "DODICESIMA": "XII",
    "ULTIMO": "ULTIMA", "ULTIMA": "ULTIMA",
}


# ---------------------------------------------------------------------------
# Загальні утиліти
# ---------------------------------------------------------------------------

def fold(value: str) -> str:
    """Нижній регістр без діакритики — для пошуку та мапінгу."""
    value = unicodedata.normalize("NFKD", value or "")
    value = "".join(ch for ch in value if not unicodedata.combining(ch))
    value = value.replace("œ", "oe").replace("æ", "ae")
    return re.sub(r"\s+", " ", value).strip().lower()


def clean_space(value: str) -> str:
    return re.sub(r"\s+", " ", (value or "").replace("\xa0", " ")).strip()


def read_json(path: Path, fallback: Any = None) -> Any:
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except FileNotFoundError:
        return fallback
    except json.JSONDecodeError as exc:
        raise SystemExit(f"Некоректний JSON у {path}: {exc}") from exc


def write_json(path: Path, value: Any) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_suffix(path.suffix + ".tmp")
    tmp.write_text(json.dumps(value, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    tmp.replace(path)


def now_stamp() -> str:
    return datetime.now().strftime("%Y%m%d-%H%M%S")


def load_spec(spec_path: Path) -> dict[str, Any]:
    spec = read_json(spec_path)
    if not isinstance(spec, dict):
        raise SystemExit(f"Специфікація не знайдена або порожня: {spec_path}")
    for key in ("operaId", "source", "metadata", "roles"):
        if key not in spec:
            raise SystemExit(f"У специфікації відсутнє поле «{key}»: {spec_path}")

    answers_path = spec_path.resolve().parent / "answers.json"
    answers = read_json(answers_path, {}) or {}
    if isinstance(answers, dict):
        role_map = {role["id"]: role for role in spec.get("roles", [])}
        for label, role_id in (answers.get("speakerAliases") or {}).items():
            role = role_map.get(role_id)
            if role is not None:
                role.setdefault("aliases", [])
                if label not in role["aliases"]:
                    role["aliases"].append(label)
        existing_rules = {(r.get("match"), r.get("formOriginal")) for r in spec.get("pieceRules", [])}
        for rule in answers.get("pieceRules") or []:
            key = (rule.get("match"), rule.get("formOriginal"))
            if key not in existing_rules:
                spec.setdefault("pieceRules", []).append(rule)
                existing_rules.add(key)
        for key in ("knownEmptyPieces", "plainStageDirections"):
            if answers.get(key):
                spec[key] = list(dict.fromkeys([*spec.get(key, []), *answers[key]]))
    return spec


def spec_dir(spec_path: Path) -> Path:
    return spec_path.resolve().parent


# ---------------------------------------------------------------------------
# Завантаження джерела
# ---------------------------------------------------------------------------

def fetch_source(spec: dict[str, Any], spec_path: Path, force: bool = False) -> Path:
    src = spec["source"]
    cache = spec_dir(spec_path) / src.get("cacheFile", "source.html")
    if cache.exists() and not force:
        print(f"Кеш уже існує: {cache.relative_to(ROOT)}")
        return cache

    url = src["url"]
    print(f"Завантажую {url} ...")
    request = urllib.request.Request(url, headers={"User-Agent": "LibrettoStudioImporter/1.0"})
    with urllib.request.urlopen(request, timeout=60) as response:
        raw = response.read()

    text = None
    used = None
    for encoding in src.get("encodingCandidates", ["utf-8", "cp1252"]):
        try:
            text = raw.decode(encoding)
            used = encoding
            break
        except UnicodeDecodeError:
            continue
    if text is None:
        text = raw.decode("utf-8", errors="replace")
        used = "utf-8/replace"

    cache.parent.mkdir(parents=True, exist_ok=True)
    cache.write_text(text, encoding="utf-8")
    digest = hashlib.sha256(text.encode("utf-8")).hexdigest()
    print(f"Збережено: {cache.relative_to(ROOT)} ({len(raw)} байт, декодовано як {used})")
    print(f"SHA-256: {digest}")
    return cache


def load_source_text(spec: dict[str, Any], spec_path: Path) -> str:
    cache = spec_dir(spec_path) / spec["source"].get("cacheFile", "source.html")
    if not cache.exists():
        fetch_source(spec, spec_path)
    return cache.read_text(encoding="utf-8")


# ---------------------------------------------------------------------------
# HTML-адаптер лібрето
# ---------------------------------------------------------------------------

def extract_paragraphs(html: str) -> list[str]:
    body = html
    match = re.search(r"<body[^>]*>(.*)</body>", html, flags=re.S | re.I)
    if match:
        body = match.group(1)
    paras = re.findall(r"<p[^>]*>(.*?)</p>", body, flags=re.S | re.I)
    # Деякі архівні сторінки не використовують <p>, а розділяють блоки <br><br>.
    if len(paras) <= 2:
        # Нормалізуємо <hr> як роздільник блоку.
        body2 = re.sub(r"<hr[^>]*>", "<br><br>", body, flags=re.I)
        blocks = re.split(r"(?:<br\s*/?>\s*){2,}", body2, flags=re.I)
        return [b.strip() for b in blocks if clean_space(re.sub(r"<[^>]+>", " ", b))]
    return paras


def split_segments(paragraph_html: str) -> list[dict[str, Any]]:
    """Розбиває <p> на рядки <br>, зберігаючи прапорці italic/bold."""
    segments: list[dict[str, Any]] = []
    buffer: list[str] = []
    italic = 0
    bold = 0

    def flush() -> None:
        text = clean_space(html_unescape("".join(buffer)))
        if text:
            segments.append({"text": text, "italic": italic > 0, "bold": bold > 0})
        buffer.clear()

    def html_unescape(value: str) -> str:
        from html import unescape
        return unescape(value)

    for token in re.split(r"(<[^>]+>)", paragraph_html):
        if not token:
            continue
        if token.startswith("<"):
            low = token.lower()
            if re.match(r"<br\s*/?>", low):
                flush()
            elif re.match(r"</i\s*>", low) or re.match(r"</em\s*>", low):
                flush()
                italic = max(0, italic - 1)
            elif re.match(r"<i[\s>]", low) or re.match(r"<em[\s>]", low):
                flush()
                italic += 1
            elif re.match(r"</b\s*>", low) or re.match(r"</strong\s*>", low):
                flush()
                bold = max(0, bold - 1)
            elif re.match(r"<b[\s>]", low) or re.match(r"<strong[\s>]", low):
                flush()
                bold += 1
            # <img> та інші теги просто ігноруємо
        else:
            buffer.append(token)
    flush()
    return segments


# ---------------------------------------------------------------------------
# Парсер
# ---------------------------------------------------------------------------

class LibrettoParser:
    def __init__(self, spec: dict[str, Any]):
        self.spec = spec
        self.opera_id = spec["operaId"]
        self.acts: list[dict[str, Any]] = []
        self.act: dict[str, Any] | None = None
        self.scene: dict[str, Any] | None = None
        self.current_piece: dict[str, Any] | None = None
        self.current_roles: list[str] = []
        self.current_label: str = ""
        self.pending_stage: list[str] = []
        self.act_setting: list[str] = []
        self.line_num = 0
        self.scene_seq = 0
        self.scene_line_seq = 0
        self.pieces: list[dict[str, Any]] = []
        self.questions: list[dict[str, Any]] = []
        self.notes: list[str] = []
        self.unknown_labels: dict[str, int] = {}
        self.plain_stage = {fold(x) for x in spec.get("plainStageDirections", [])}
        self.role_aliases = self._build_role_aliases()
        self.started = False

    # -- ролі ---------------------------------------------------------------
    def _build_role_aliases(self) -> dict[str, str]:
        aliases: dict[str, str] = {}
        for role in self.spec["roles"]:
            for candidate in [role.get("name", ""), role.get("nameUk", ""), *role.get("aliases", [])]:
                key = self._label_key(candidate)
                if key:
                    aliases[key] = role["id"]
        return aliases

    @staticmethod
    def _label_key(label: str) -> str:
        value = clean_space(label)
        value = value.strip(" .,:;")
        value = re.sub(r"^(LE|LA|LES|L')\s+", "", value, flags=re.I)
        return fold(value)

    def resolve_speaker(self, label: str) -> list[str]:
        raw = clean_space(label).strip(" .,:;")
        key = self._label_key(raw)
        if key in self.role_aliases:
            return [self.role_aliases[key]]

        parts = [p for p in re.split(r"\s*(?:,|\s+E\s+|\s+ED\s+|\s+ET\s+|\s+&\s*)\s*", raw, flags=re.I) if p]
        if len(parts) > 1:
            resolved: list[str] = []
            for part in parts:
                role_id = self.role_aliases.get(self._label_key(part))
                if not role_id:
                    resolved = []
                    break
                if role_id not in resolved:
                    resolved.append(role_id)
            if resolved:
                return resolved

        pattern = self.spec.get("choirFallbackPattern", "")
        if pattern and re.search(pattern, fold(raw), flags=re.I):
            return ["coro"]

        self.unknown_labels[raw] = self.unknown_labels.get(raw, 0) + 1
        self.questions.append({
            "id": f"unknown-label-{len(self.questions) + 1:03d}",
            "type": "unknown_speaker",
            "prompt": f"Невідомий підпис мовця «{raw}». До якої ролі його віднести?",
            "context": {"label": raw, "count": self.unknown_labels[raw]},
            "options": [r["id"] for r in self.spec["roles"]],
            "answer": None,
        })
        # Безпечний fallback, щоб імпорт не падав; питання залишається у звіті.
        return ["coro"]

    # -- службове -----------------------------------------------------------
    def _new_question(self, qtype: str, prompt: str, context: dict[str, Any], options: list[str] | None = None) -> None:
        self.questions.append({
            "id": f"{qtype}-{len(self.questions) + 1:03d}",
            "type": qtype,
            "prompt": prompt,
            "context": context,
            "options": options or [],
            "answer": None,
        })

    def _ensure_act(self, act_index: int) -> dict[str, Any]:
        while len(self.acts) < act_index:
            idx = len(self.acts) + 1
            self.acts.append({
                "operaId": self.opera_id,
                "actIndex": idx,
                "actTitle": self.spec.get("actTitles", [])[idx - 1] if idx - 1 < len(self.spec.get("actTitles", [])) else f"Дія {idx}",
                "actTitleOriginal": self.spec.get("actTitlesOriginal", [])[idx - 1] if idx - 1 < len(self.spec.get("actTitlesOriginal", [])) else f"Acte {idx}",
                "scenes": [],
            })
        self.act = self.acts[act_index - 1]
        return self.act

    def _ensure_scene(self) -> dict[str, Any]:
        if self.scene is not None:
            return self.scene
        self._ensure_act(len(self.acts) or 1)
        self.scene_seq = (self.scene_seq or 0) + 1
        self.scene_line_seq = 0
        self.scene = {
            "id": f"{self.opera_id}-act{self.act['actIndex']}-sc{self.scene_seq}",
            "number": f"Scène {to_roman(self.scene_seq)}",
            "numberUk": f"Сцена {to_roman(self.scene_seq)}",
            "title": "—",
            "titleUk": "—",
            "tempoNote": "",
            "setting": "",
            "settingOriginal": "",
            "lines": [],
            "_pieces": [],
            "_setting_parts": list(self.act_setting),
        }
        self.act["scenes"].append(self.scene)
        self.scene_seq_in_act = len(self.act["scenes"])
        self._new_question(
            "implicit_scene",
            "Репліка з’явилася до заголовка SCÈNE — створено сцену неявно.",
            {"act": self.act["actIndex"], "scene": self.scene["id"]},
        )
        return self.scene

    def _note_piece_in_scene(self, piece: dict[str, Any], scene: dict[str, Any]) -> None:
        uid = piece.get("uid") or piece["key"]
        if uid not in scene["_pieces"]:
            scene["_pieces"].append(uid)

    # -- заголовки ----------------------------------------------------------
    def parse(self, html: str) -> dict[str, Any]:
        for paragraph in extract_paragraphs(html):
            segments = split_segments(paragraph)
            if not segments:
                continue
            self._handle_paragraph(segments)

        self._finalize()
        return {
            "operaId": self.opera_id,
            "schemaVersion": SCHEMA_VERSION,
            "acts": self.acts,
            "questions": self.questions,
            "notes": self.notes,
            "unknownLabels": self.unknown_labels,
            "pieces": self.pieces,
        }

    def _handle_paragraph(self, segments: list[dict[str, Any]]) -> None:
        first = segments[0]
        text = first["text"]

        act_match = re.match(r"^(?:ACTE|ATTO)\s+(.+?)$", text, flags=re.I)
        if act_match and not first["italic"]:
            self.started = True
            self._start_act(act_match.group(1).strip(), segments[1:])
            return

        if not self.started:
            return

        scene_match = re.match(r"^SC[ÈE]N[EA]\s*(.+)?$", text, flags=re.I)
        if scene_match and not first["italic"]:
            self._start_scene(scene_match.group(1) or "", segments[1:])
            return

        piece_match = re.match(r"^(?:N\s*[°ºo.]|No\.?)\s*(\d+)\s*(?:[-–—.:]\s*)?(.*)$", text, flags=re.I)
        if piece_match and not first["italic"]:
            self._start_piece(int(piece_match.group(1)), clean_space(piece_match.group(2)))
            return

        # "Recitativo" / "Recitativo ed Aria" як окремий заголовок (без номера) — трактуємо як номер/секцію.
        recit_match = re.match(r"^(Recitativo(?:\s+ed\s+Aria)?)(.*)$", text, flags=re.I)
        if recit_match and not first["italic"] and len(segments) == 1:
            self._start_piece_text(recit_match.group(1).strip(), clean_space(recit_match.group(2)))
            return

        if self._is_subheading(segments):
            label = clean_space(" ".join(s["text"] for s in segments))
            self.notes.append(f"Підзаголовок джерела (пропущено): {label}")
            return

        if self._is_label(first):
            self._start_speaker(clean_space(text).strip(" .,:;"), segments[1:])
            return

        # Параграф без підпису: або продовження попереднього мовця, або ремарка.
        self._handle_unlabelled(segments)

    def _is_subheading(self, segments: list[dict[str, Any]]) -> bool:
        if not segments:
            return False
        joined = clean_space(" ".join(s["text"] for s in segments))
        if re.fullmatch(r"(I|II|III|IV|V)\.", joined):
            return True
        # «Invocation», «Romance [Supplément de Gounod]» — жирний підзаголовок.
        bold_only = any(s["bold"] for s in segments) and all(s["bold"] or s["italic"] for s in segments)
        if bold_only and len(joined.split()) <= 8:
            # ВАЖЛИВО: не ковтати "Recitativo" тощо — це заголовки муз. номерів, які треба обробити.
            if not re.match(r"^(?:N\s*[°ºo.]|No\.?)\s*\d+", joined, flags=re.I) and not re.match(r"^(?:Recitativo|Aria|Cavatina|Duettino|Duetto|Terzetto|Coro|Finale|Sestetto|Marcia|Ouverture|Arietta)\b", joined, flags=re.I):
                return True
        # Голий рядок «Invocation» / «Romance» без тегів трапляється рідко.
        if fold(joined) in {"invocation", "romance"}:
            return True
        return False

    def _is_label(self, segment: dict[str, Any]) -> bool:
        if segment["italic"]:
            return False
        text = clean_space(segment["text"]).strip(" .,:;")
        if not text:
            return False
        if re.fullmatch(r"(I|II|III|IV|V)\.", text):
            return False
        # Лейбли спікерів у ALL CAPS (допускаємо пробіли, апострофи, коми, «e/ed/et/&» як конектори).
        t = re.sub(r"\b(e|ed|et|y|und|and)\b", " ", text, flags=re.I)
        t = t.replace("&", " ")
        letters = re.sub(r"[^A-Za-zÀ-ÖØ-ÞŒÆ]", "", t)
        if not letters or not letters.isupper():
            return False
        # Відсікаємо довгі заголовки/рядки, які випадково повністю в капсі.
        return len(text.split()) <= 10

    def _start_act(self, raw_number: str, rest: list[dict[str, Any]]) -> None:
        key = fold(raw_number).upper()
        act_index = ROMAN_VALUES.get(ROMAN_WORDS.get(key, key.upper()))
        if not act_index:
            act_index = len(self.acts) + 1
            self._new_question("unknown_act", f"Невідомий номер акту «{raw_number}».", {"value": raw_number})
        self._finalize_act()
        self._ensure_act(act_index)
        self.scene = None
        self.scene_seq = 0
        self.scene_line_seq = 0
        self.line_num = 0
        self.current_piece = None
        self.current_roles = []
        self.current_label = ""
        self.pending_stage = []
        self.act_setting = [s["text"] for s in rest if not s["bold"]]
        if not self.act_setting and rest:
            self.act_setting = [s["text"] for s in rest]

    def _start_scene(self, raw_number: str, rest: list[dict[str, Any]]) -> None:
        if self.act is None:
            self._ensure_act(1)
        self._finalize_scene()
        raw = (raw_number or "").strip()
        key = fold(raw).upper().replace(" ", "")
        roman = ROMAN_WORDS.get(key, key)

        # Особливий випадок: "SCENA ULTIMA" / "ULTIMA" -> наступний порядковий номер акту.
        if roman in {"ULTIMA", "ULTIMO"} or key in {"ULTIMA", "ULTIMO"}:
            self.scene_seq = len(self.act["scenes"]) + 1
            scene_number = "Scena ultima"
            scene_number_uk = "Сцена остання"
        elif roman in ROMAN_VALUES:
            self.scene_seq = ROMAN_VALUES[roman]
            scene_number = f"Scena {to_roman(self.scene_seq)}"
            scene_number_uk = f"Сцена {to_roman(self.scene_seq)}"
        else:
            # Напр. "XI ED ULTIMA" або інші складені форми — беремо перше римське число, якщо є.
            m = re.search(r"\b([IVX]+)\b", raw.upper())
            if m and m.group(1) in ROMAN_VALUES:
                self.scene_seq = ROMAN_VALUES[m.group(1)]
                scene_number = f"Scena {raw.strip()}" if raw.strip() else f"Scena {to_roman(self.scene_seq)}"
                scene_number_uk = f"Сцена {raw.strip()}" if raw.strip() else f"Сцена {to_roman(self.scene_seq)}"
            else:
                self.scene_seq = len(self.act["scenes"]) + 1
                scene_number = f"Scena {raw.strip()}" if raw.strip() else f"Scena {to_roman(self.scene_seq)}"
                scene_number_uk = f"Сцена {raw.strip()}" if raw.strip() else f"Сцена {to_roman(self.scene_seq)}"
                self._new_question(
                    "unknown_scene",
                    f"Невідомий номер сцени «{raw_number}». Використано порядковий номер.",
                    {"value": raw_number, "assigned": scene_number},
                )

        self.scene_line_seq = 0
        setting_parts = [s["text"] for s in rest]
        self.scene = {
            "id": f"{self.opera_id}-act{self.act['actIndex']}-sc{self.scene_seq}",
            "number": scene_number,
            "numberUk": scene_number_uk,
            "title": "—",
            "titleUk": "—",
            "tempoNote": "",
            "setting": "",
            "settingOriginal": "",
            "lines": [],
            "_pieces": [],
            "_setting_parts": list(self.act_setting) + setting_parts,
        }
        self.act["scenes"].append(self.scene)
        self.current_roles = []
        self.current_label = ""
        self.pending_stage = []

        # Якщо номер твору з’явився до заголовка сцени — він належить цій сцені.
        if self.current_piece and not self.current_piece["emitted_start"]:
            self._note_piece_in_scene(self.current_piece, self.scene)

    def _start_piece(self, number: int, raw_title: str) -> None:
        if self.act is None:
            self._ensure_act(1)
        if self.current_piece and not self.current_piece["emitted_start"]:
            key = self.current_piece["key"]
            if key not in self.spec.get("knownEmptyPieces", []):
                self._new_question(
                    "empty_section",
                    "Попередній номер не мав жодної репліки.",
                    {"piece": key, "title": self.current_piece["title"]},
                )
        title = clean_space(raw_title)
        key = f"N° {number}"
        resolved = self._resolve_piece(title)
        piece = {
            "key": key,
            "number": number,
            "title": title,
            "titleUk": resolved["titleUk"],
            "form": resolved["form"],
            "formOriginal": resolved["formOriginal"],
            "section": f"{key} · {resolved['titleUk']}" if title else key,
            "sectionOriginal": f"{key} · {title}" if title else key,
            "emitted_start": False,
        }
        piece["uid"] = f"{key}#{len(self.pieces) + 1}"
        self.current_piece = piece
        self.pieces.append(piece)
        self.pending_stage = []
        if self.scene is not None:
            self._note_piece_in_scene(piece, self.scene)

    def _start_piece_text(self, form_original: str, raw_title: str = "") -> None:
        """Для ненумерованих заголовків на кшталт 'Recitativo'."""
        if self.act is None:
            self._ensure_act(1)
        title = clean_space(raw_title)
        # Не створюємо дубль, якщо поточний шматок вже той самий ненумерований тип і ще не випущений/щойно активний.
        if self.current_piece and self.current_piece.get("number") == 0 and fold(self.current_piece.get("formOriginal", "")) == fold(form_original):
            return
        resolved = self._resolve_piece(form_original if not title else f"{form_original} {title}".strip())
        # Для чистого "Recitativo" rule дасть form, titleUk.
        key = "Recitativo" if fold(form_original).startswith("recitativo") else form_original
        piece = {
            "key": key,
            "number": 0,
            "title": title or form_original,
            "titleUk": resolved["titleUk"] if title else resolved.get("titleUk", "Речитатив"),
            "form": resolved["form"],
            "formOriginal": resolved["formOriginal"],
            "section": f"{resolved['form']}" if not title else f"{resolved['form']} · {resolved['titleUk']}",
            "sectionOriginal": f"{form_original}" if not title else f"{form_original} · {title}",
            "emitted_start": False,
        }
        piece["uid"] = f"{key}#{len(self.pieces) + 1}"
        self.current_piece = piece
        self.pieces.append(piece)
        self.pending_stage = []
        if self.scene is not None:
            self._note_piece_in_scene(piece, self.scene)

    def _resolve_piece(self, title: str) -> dict[str, str]:
        folded = fold(title)
        for rule in self.spec.get("pieceRules", []):
            if fold(rule["match"]) in folded:
                return {
                    "titleUk": rule.get("titleUk") or title,
                    "form": rule.get("form") or rule.get("formOriginal") or title,
                    "formOriginal": rule.get("formOriginal") or title,
                }
        self._new_question(
            "unknown_piece_form",
            f"Немає правила для назви твору «{title}». Додайте form/titleUk у spec.",
            {"title": title},
        )
        return {"titleUk": title, "form": title, "formOriginal": title}

    def _start_speaker(self, label: str, rest: list[dict[str, Any]]) -> None:
        roles = self.resolve_speaker(label)
        self.current_roles = roles
        self.current_label = label
        self._consume_body(rest)

    def _handle_unlabelled(self, segments: list[dict[str, Any]]) -> None:
        # Окрема ремарка перед першою реплікою сцени стає описом сцени.
        if all(s["italic"] for s in segments):
            self._add_stage([s["text"] for s in segments])
            return
        if self.current_roles:
            self._consume_body(segments)
            return
        # Немає активного мовця — трактуємо як ремарку/опис.
        self._add_stage([s["text"] for s in segments])

    def _consume_body(self, segments: list[dict[str, Any]]) -> None:
        for segment in segments:
            text = segment["text"]
            if segment["bold"]:
                self.notes.append(f"Внутрішній підзаголовок (пропущено): {text}")
                continue
            if segment["italic"] or fold(text) in self.plain_stage:
                self.pending_stage.append(text)
                continue
            self._create_line(text)
        if self.pending_stage and self.scene is not None and self.scene["lines"]:
            last = self.scene["lines"][-1]
            extra = " ".join(self.pending_stage).strip()
            if extra:
                existing = last.get("stageDirection", "")
                last["stageDirection"] = (existing + " " + extra).strip()
            self.pending_stage = []

    def _add_stage(self, parts: list[str]) -> None:
        parts = [p for p in parts if p]
        if not parts:
            return
        if self.scene is not None and not self.scene["lines"]:
            self.scene["_setting_parts"].extend(parts)
        elif self.scene is not None:
            self.pending_stage.extend(parts)
        else:
            self.act_setting.extend(parts)

    # -- репліки ------------------------------------------------------------
    def _create_line(self, text: str) -> None:
        text = clean_space(text)
        if not text:
            return
        if not re.search(r"[A-Za-zÀ-ÖØ-öø-ÿŒœÆæ]", text):
            # Самотня пунктуація з джерела — не створюємо порожню репліку.
            self.notes.append(f"Пропущено рядок без слів: {text!r}")
            return
        scene = self._ensure_scene()
        piece = self.current_piece
        if piece is None:
            piece = {
                "key": "N° ?", "number": 0, "title": "", "titleUk": "",
                "form": "Сцена", "formOriginal": "Scène",
                "section": "N° ? · Сцена", "sectionOriginal": "N° ? · Scène",
                "emitted_start": False, "uid": "N° ?#0",
            }
            self.current_piece = piece
            self._new_question(
                "line_without_piece",
                "Репліка з’явилася до заголовка N° — створено умовний номер.",
                {"text": text[:120]},
            )

        if not self.current_roles:
            self._new_question(
                "line_without_speaker",
                "Репліка без підпису мовця.",
                {"text": text[:120]},
            )

        self.scene_line_seq += 1
        self.line_num += 1
        is_start = not piece["emitted_start"]
        piece["emitted_start"] = True
        self._note_piece_in_scene(piece, scene)

        stage = " ".join(self.pending_stage).strip()
        self.pending_stage = []

        line = {
            "id": f"{self.opera_id}-{self.act['actIndex']}-{self.scene_seq}-{self.scene_line_seq:02d}",
            "num": self.line_num,
            "roles": list(self.current_roles),
            "speakerLabel": self.current_label,
            "stageDirection": stage,
            "piece": piece["key"],
            "pieceId": piece.get("uid") or piece["key"],
            "form": piece["form"],
            "formOriginal": piece["formOriginal"],
            "pieceTitle": piece["title"],
            "pieceTitleUk": piece["titleUk"],
            "section": piece["section"],
            "sectionOriginal": piece["sectionOriginal"],
            "isSectionStart": is_start,
            "sourceText": text,
            "meaning": "",
            "words": tokenize(text),
        }
        scene["lines"].append(line)

    # -- фіналізація --------------------------------------------------------
    def _finalize_scene(self) -> None:
        if not self.scene or self.act is None:
            return
        scene = self.scene
        setting = clean_space(" ".join(dict.fromkeys(p for p in scene.pop("_setting_parts", []) if p)))
        scene["setting"] = setting
        scene["settingOriginal"] = setting

        piece_map = {p.get("uid", p["key"]): p for p in self.pieces}
        labels: list[str] = []
        labels_uk: list[str] = []
        for key in scene.get("_pieces", []):
            piece = piece_map.get(key)
            if not piece:
                continue
            labels.append(piece_label(piece, "original"))
            labels_uk.append(piece_label(piece, "uk"))
        scene["title"] = " · ".join(dict.fromkeys(labels)) or "—"
        scene["titleUk"] = " · ".join(dict.fromkeys(labels_uk)) or "—"
        scene.pop("_pieces", None)
        self.scene = None

    def _finalize_act(self) -> None:
        self._finalize_scene()
        if self.act is not None and not self.act["scenes"]:
            self._new_question(
                "empty_act",
                "Акт не містить жодної сцени.",
                {"act": self.act["actIndex"]},
            )

    def _finalize(self) -> None:
        self._finalize_act()
        while self.act is not None and len(self.acts) < len(self.spec.get("actTitles", [])):
            idx = len(self.acts) + 1
            self._ensure_act(idx)
            self._finalize_act()


def piece_label(piece: dict[str, Any], lang: str) -> str:
    title = piece["titleUk"] if lang == "uk" else piece["title"]
    return f"{piece['key']} · {title}" if title else piece["key"]


def to_roman(number: int) -> str:
    values = [(10, "X"), (9, "IX"), (5, "V"), (4, "IV"), (1, "I")]
    result = ""
    for value, numeral in values:
        while number >= value:
            result += numeral
            number -= value
    return result or "I"


def tokenize(text: str) -> list[dict[str, str]]:
    words: list[dict[str, str]] = []
    for token in text.split():
        core = token.strip("«»„“”\"'()[]{}…—–-.,;:!?¿¡")
        if not core:
            continue
        if not re.search(r"[A-Za-zÀ-ÖØ-öø-ÿŒœÆæ]", core):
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


# ---------------------------------------------------------------------------
# Звіт і перевірка
# ---------------------------------------------------------------------------

STOPWORDS = set()


def collect_stats(acts: list[dict[str, Any]]) -> dict[str, Any]:
    per_act = []
    total_lines = 0
    total_words = 0
    all_ids: set[str] = set()
    duplicate_ids: list[str] = []
    empty_scenes: list[str] = []
    for act in acts:
        act_lines = 0
        act_words = 0
        scenes = []
        for scene in act.get("scenes", []):
            lines = scene.get("lines", [])
            if not lines:
                empty_scenes.append(scene["id"])
            scene_words = sum(len(line.get("words", [])) for line in lines)
            for line in lines:
                if line["id"] in all_ids:
                    duplicate_ids.append(line["id"])
                all_ids.add(line["id"])
            act_lines += len(lines)
            act_words += scene_words
            scenes.append({
                "id": scene["id"],
                "number": scene.get("number"),
                "title": scene.get("title"),
                "lines": len(lines),
                "words": scene_words,
            })
        per_act.append({
            "actIndex": act["actIndex"],
            "actTitle": act.get("actTitle"),
            "scenes": scenes,
            "sceneCount": len(scenes),
            "lines": act_lines,
            "words": act_words,
        })
        total_lines += act_lines
        total_words += act_words
    return {
        "perAct": per_act,
        "totalActs": len(acts),
        "totalScenes": sum(a["sceneCount"] for a in per_act),
        "totalLines": total_lines,
        "totalWords": total_words,
        "duplicateIds": duplicate_ids,
        "emptyScenes": empty_scenes,
    }


def analyze_source(html: str, spec: dict[str, Any]) -> dict[str, Any]:
    text = re.sub(r"<[^>]+>", " ", html)
    from html import unescape
    text = unescape(text)
    text = clean_space(text)
    typos = []
    for item in spec.get("typoCandidates", []):
        matches = list(re.finditer(item["pattern"], text, flags=re.I))
        if matches:
            typos.append({
                "pattern": item["pattern"],
                "note": item["note"],
                "count": len(matches),
                "examples": [text[max(0, m.start() - 45):m.end() + 45] for m in matches[:3]],
            })
    return {"typoCandidates": typos}


def build_review(spec: dict[str, Any], parsed: dict[str, Any], source_html: str) -> dict[str, Any]:
    stats = collect_stats(parsed["acts"])
    expectations = spec.get("expectations", {})
    checks: list[dict[str, Any]] = []

    def check(name: str, ok: bool, expected: Any = None, actual: Any = None) -> None:
        checks.append({"name": name, "ok": ok, "expected": expected, "actual": actual})

    check("actCount", stats["totalActs"] == expectations.get("actCount", stats["totalActs"]),
          expectations.get("actCount"), stats["totalActs"])
    expected_scenes = expectations.get("sceneCounts")
    if expected_scenes:
        actual_scenes = [a["sceneCount"] for a in stats["perAct"]]
        check("sceneCounts", actual_scenes == expected_scenes, expected_scenes, actual_scenes)
    check("pieceCount", len(parsed["pieces"]) == expectations.get("pieceCount", len(parsed["pieces"])),
          expectations.get("pieceCount"), len(parsed["pieces"]))
    check("noDuplicateLineIds", not stats["duplicateIds"], [], stats["duplicateIds"])

    # Номери творів
    numbers = [p["number"] for p in parsed["pieces"]]
    seen = set()
    duplicates = sorted({n for n in numbers if n in seen or seen.add(n)}, key=lambda n: n)
    # Ігноруємо номер 0 (ненумеровані секції типу Recitativo).
    duplicates = [n for n in duplicates if n != 0]
    missing = []
    numbered = [n for n in numbers if n > 0]
    if numbered:
        present = {p["key"] for p in parsed["pieces"]}
        for n in range(1, max(numbered) + 1):
            key = f"N° {n}"
            if key not in present:
                missing.append(key)

    known_missing = expectations.get("knownMissingPieceNumbers", [])
    known_duplicates = expectations.get("knownDuplicatePieceNumbers", [])
    known_missing_keys = {f"N° {n.split()[-1]}" for n in known_missing}
    known_duplicate_keys = {f"N° {n.split()[-1]}" for n in known_duplicates}
    check("missingPieceNumbers", set(missing) <= known_missing_keys, sorted(known_missing_keys), missing)
    duplicate_keys = [f"N° {n}" for n in duplicates]
    check("duplicatePieceNumbers", set(duplicate_keys) <= known_duplicate_keys, sorted(known_duplicate_keys), duplicate_keys)

    empty_sections = [p for p in parsed["pieces"] if p["key"] not in set(spec.get("knownEmptyPieces", [])) and not any(
        line.get("pieceId") == p.get("uid") for act in parsed["acts"] for scene in act["scenes"] for line in scene["lines"]
    )]
    check("noEmptySections", not empty_sections, [], [p["key"] for p in empty_sections])

    source_analysis = analyze_source(source_html, spec)

    return {
        "operaId": spec["operaId"],
        "generatedAt": datetime.now().isoformat(timespec="seconds"),
        "source": spec["source"]["url"],
        "stats": stats,
        "checks": checks,
        "pieceNumbers": {
            "seen": [f"N° {n}" for n in numbers],
            "duplicates": duplicate_keys,
            "missing": missing,
            "knownMissing": sorted(known_missing_keys),
            "knownDuplicates": sorted(known_duplicate_keys),
        },
        "questions": parsed["questions"],
        "unknownLabels": parsed["unknownLabels"],
        "notes": parsed["notes"],
        "sourceAnalysis": source_analysis,
        "ok": all(c["ok"] for c in checks) and not parsed["unknownLabels"],
    }


def render_review_md(review: dict[str, Any]) -> str:
    stats = review["stats"]
    lines = [
        f"# Звіт імпорту: {review['operaId']}",
        "",
        f"- Джерело: {review['source']}",
        f"- Згенеровано: {review['generatedAt']}",
        f"- Статус: {'✅ OK' if review['ok'] else '⚠️ ПОТРЕБУЄ УВАГИ'}",
        "",
        "## Підсумок",
        "",
        f"- Актів: {stats['totalActs']}",
        f"- Сцен: {stats['totalScenes']}",
        f"- Рядків: {stats['totalLines']}",
        f"- Слів: {stats['totalWords']}",
        "",
        "| Акт | Сцен | Рядків | Слів |",
        "|---|---:|---:|---:|",
    ]
    for act in stats["perAct"]:
        lines.append(f"| {act['actTitle']} | {act['sceneCount']} | {act['lines']} | {act['words']} |")

    lines += ["", "## Перевірки", ""]
    for check in review["checks"]:
        mark = "✅" if check["ok"] else "❌"
        lines.append(f"- {mark} `{check['name']}` — очікувано: `{check['expected']}`, отримано: `{check['actual']}`")

    pn = review["pieceNumbers"]
    lines += ["", "## Номери творів", ""]
    lines.append(f"- Знайдено: {', '.join(pn['seen']) or '—'}")
    lines.append(f"- Відсутні: {', '.join(pn['missing']) or '—'}")
    lines.append(f"- Дублікати: {', '.join(pn['duplicates']) or '—'}")

    if review["questions"]:
        lines += ["", "## Питання", ""]
        for q in review["questions"]:
            lines.append(f"- **{q['type']}**: {q['prompt']} `{json.dumps(q['context'], ensure_ascii=False)}`")

    if review["unknownLabels"]:
        lines += ["", "## Невідомі підписи", ""]
        for label, count in review["unknownLabels"].items():
            lines.append(f"- `{label}` — {count}")

    if review["notes"]:
        lines += ["", "## Примітки парсера", ""]
        for note in review["notes"]:
            lines.append(f"- {note}")

    if review["sourceAnalysis"]["typoCandidates"]:
        lines += ["", "## Підозрілі місця джерела (не виправлено)", ""]
        for item in review["sourceAnalysis"]["typoCandidates"]:
            lines.append(f"- `{item['pattern']}` × {item['count']} — {item['note']}")
            for example in item["examples"]:
                lines.append(f"  - …{example}…")

    lines.append("")
    return "\n".join(lines)


# ---------------------------------------------------------------------------
# Запис даних
# ---------------------------------------------------------------------------

def draft_paths(spec_path: Path, spec: dict[str, Any]) -> tuple[Path, Path]:
    base = spec_dir(spec_path) / "draft"
    return base / "acts", base / "catalog-entry.json"


def write_draft(spec_path: Path, spec: dict[str, Any], parsed: dict[str, Any], review: dict[str, Any]) -> None:
    acts_dir, catalog_file = draft_paths(spec_path, spec)
    if acts_dir.exists():
        shutil.rmtree(acts_dir)
    acts_dir.mkdir(parents=True, exist_ok=True)
    for act in parsed["acts"]:
        write_json(acts_dir / f"act{act['actIndex']}.json", act)
    write_json(catalog_file, build_catalog_entry(spec, parsed))
    write_json(spec_dir(spec_path) / "review.json", review)
    (spec_dir(spec_path) / "review.md").write_text(render_review_md(review), encoding="utf-8")
    write_json(spec_dir(spec_path) / "questions.json", parsed["questions"])
    print(f"Чернетку записано: {acts_dir.relative_to(ROOT)}")
    print(f"Звіт: {(spec_dir(spec_path) / 'review.md').relative_to(ROOT)}")
    print(f"Питань: {len(parsed['questions'])}")


def build_catalog_entry(spec: dict[str, Any], parsed: dict[str, Any]) -> dict[str, Any]:
    meta = spec["metadata"]
    entry: dict[str, Any] = {
        "id": spec["operaId"],
        "titleUk": meta["titleUk"],
        "titleOriginal": meta["titleOriginal"],
        "catalogNumber": meta.get("catalogNumber", ""),
        "composer": meta["composer"],
        "composerOriginal": meta.get("composerOriginal", meta["composer"]),
        "language": meta["language"],
        "languageOriginal": meta.get("languageOriginal", meta["language"]),
        "speechLang": meta.get("speechLang", ""),
        "audioLang": meta.get("audioLang", ""),
        "librettist": meta.get("librettist", ""),
        "librettistOriginal": meta.get("librettistOriginal", ""),
        "premiere": meta.get("premiere", ""),
        "premiereOriginal": meta.get("premiereOriginal", ""),
        "roles": [
            {
                "id": role["id"],
                "name": role.get("name", role["id"]),
                "nameUk": role.get("nameUk", role.get("name", role["id"])),
                "voice": role.get("voice", ""),
                "voiceOriginal": role.get("voiceOriginal", role.get("voice", "")),
            }
            for role in spec["roles"]
        ],
        "acts": [],
    }
    if spec.get("arias"):
        entry["arias"] = spec["arias"]
    for act in parsed["acts"]:
        entry["acts"].append({
            "actIndex": act["actIndex"],
            "actTitle": act["actTitle"],
            "actTitleOriginal": act["actTitleOriginal"],
            "file": f"./data/{spec['operaId']}/act{act['actIndex']}.json",
            "scenes": [
                {
                    "id": scene["id"],
                    "number": scene["number"],
                    "numberUk": scene["numberUk"],
                    "title": scene["title"],
                    "titleUk": scene["titleUk"],
                    "tempoNote": scene.get("tempoNote", ""),
                    "setting": scene.get("setting", ""),
                    "settingOriginal": scene.get("settingOriginal", ""),
                }
                for scene in act["scenes"]
            ],
        })
    return entry


def validate_for_apply(parsed: dict[str, Any], review: dict[str, Any], spec: dict[str, Any]) -> list[str]:
    errors: list[str] = []
    role_ids = {r["id"] for r in spec["roles"]}
    for act in parsed["acts"]:
        if not act["scenes"]:
            errors.append(f"Акт {act['actIndex']} не має сцен")
        for scene in act["scenes"]:
            if not scene["lines"]:
                errors.append(f"Порожня сцена: {scene['id']}")
            for line in scene["lines"]:
                if not line["roles"]:
                    errors.append(f"Репліка без ролі: {line['id']}")
                for role_id in line["roles"]:
                    if role_id not in role_ids:
                        errors.append(f"Невідома роль «{role_id}» у {line['id']}")
                if not line.get("piece") or not line.get("form"):
                    errors.append(f"Немає piece/form: {line['id']}")
                if not line.get("words"):
                    errors.append(f"Немає слів: {line['id']}")
    for check in review["checks"]:
        if not check["ok"]:
            errors.append(f"Перевірка не пройдена: {check['name']} ({check['expected']} != {check['actual']})")
    return errors


def backup_existing(spec: dict[str, Any], spec_path: Path) -> Path:
    stamp = now_stamp()
    backup = BACKUPS_DIR / f"import-{spec['operaId']}-{stamp}"
    backup.mkdir(parents=True, exist_ok=True)
    if CATALOG_PATH.exists():
        shutil.copy2(CATALOG_PATH, backup / "catalog.json")
    opera_dir = DATA_DIR / spec["operaId"]
    if opera_dir.exists():
        target = backup / spec["operaId"]
        shutil.copytree(opera_dir, target)
    print(f"Бекап: {backup.relative_to(ROOT)}")
    return backup


def merge_catalog(entry: dict[str, Any]) -> None:
    catalog = read_json(CATALOG_PATH, {"schemaVersion": SCHEMA_VERSION, "operas": []})
    catalog["schemaVersion"] = SCHEMA_VERSION
    operas = [op for op in catalog.get("operas", []) if op.get("id") != entry["id"]]
    operas.append(entry)
    catalog["operas"] = operas
    write_json(CATALOG_PATH, catalog)
    print(f"Каталог оновлено: {CATALOG_PATH.relative_to(ROOT)}")


def apply_import(spec: dict[str, Any], spec_path: Path, parsed: dict[str, Any], review: dict[str, Any], force: bool = False) -> None:
    errors = validate_for_apply(parsed, review, spec)
    if errors and not force:
        print("Імпорт зупинено. Знайдено проблеми:", file=sys.stderr)
        for error in errors:
            print(f"  - {error}", file=sys.stderr)
        print("Запустіть з --force, щоб записати попри попередження.", file=sys.stderr)
        raise SystemExit(2)

    backup_existing(spec, spec_path)
    opera_dir = DATA_DIR / spec["operaId"]
    opera_dir.mkdir(parents=True, exist_ok=True)
    for act in parsed["acts"]:
        write_json(opera_dir / f"act{act['actIndex']}.json", act)
    merge_catalog(build_catalog_entry(spec, parsed))
    write_json(spec_dir(spec_path) / "review.json", review)
    (spec_dir(spec_path) / "review.md").write_text(render_review_md(review), encoding="utf-8")
    write_json(spec_dir(spec_path) / "questions.json", parsed["questions"])
    print(f"Записано {len(parsed['acts'])} файлів у {opera_dir.relative_to(ROOT)}")


# ---------------------------------------------------------------------------
# CLI
# ---------------------------------------------------------------------------

def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Імпортер оперних лібрето для Libretto Studio")
    parser.add_argument("command", choices=["fetch", "parse", "review", "apply"])
    parser.add_argument("--spec", required=True, help="Шлях до spec.json")
    parser.add_argument("--force", action="store_true", help="Перезаписати кеш або записати дані попри попередження")
    args = parser.parse_args(argv)

    spec_path = Path(args.spec)
    if not spec_path.is_absolute():
        spec_path = ROOT / spec_path
    spec = load_spec(spec_path)

    if args.command == "fetch":
        fetch_source(spec, spec_path, force=args.force)
        return 0

    source_html = load_source_text(spec, spec_path)
    parsed = LibrettoParser(spec).parse(source_html)
    review = build_review(spec, parsed, source_html)

    if args.command == "parse":
        write_draft(spec_path, spec, parsed, review)
        print(f"Перевірки: {sum(1 for c in review['checks'] if c['ok'])}/{len(review['checks'])} OK")
        return 0

    if args.command == "review":
        write_json(spec_dir(spec_path) / "review.json", review)
        (spec_dir(spec_path) / "review.md").write_text(render_review_md(review), encoding="utf-8")
        write_json(spec_dir(spec_path) / "questions.json", parsed["questions"])
        print(render_review_md(review))
        return 0

    if args.command == "apply":
        apply_import(spec, spec_path, parsed, review, force=args.force)
        return 0

    return 1


if __name__ == "__main__":
    raise SystemExit(main())
