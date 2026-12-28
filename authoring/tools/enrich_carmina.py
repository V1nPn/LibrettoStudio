#!/usr/bin/env python3
"""Enrich Carmina Burana chamber data with dictionary-backed glosses and rule-based Latin IPA.

Stages:
  --extract  Extract unique (normalized_word, lang) tokens from act JSON into tokens file.
  --lookup   Match tokens against local Kaikki/Wiktextract JSONL dumps and update glossary.
  --apply    Apply glossary entries (+ rule-based ecclesiastical Latin IPA) back to act JSON.

Designed to be conservative: it does not invent semantic values. It only fills fields from
verified/dict_matched glossary entries (or rule-derived IPA for Latin where explicitly allowed).
"""
from __future__ import annotations

import argparse
import json
import re
import sys
import unicodedata
from pathlib import Path
from typing import Any, Dict, Iterable, List, Optional, Tuple

from paths import DICTIONARIES_DIR, REPO_ROOT  # noqa: E402

ROOT = REPO_ROOT
DEFAULT_ACT = ROOT / "data/chamber/orff-carmina-burana/act1.json"
DEFAULT_ACTS = [
    ROOT / "data/chamber/orff-carmina-burana/act1.json",
    ROOT / "data/chamber/orff-carmina-burana/act2.json",
    ROOT / "data/chamber/orff-carmina-burana/act3.json",
]
DEFAULT_TOKENS = DICTIONARIES_DIR / "carmina-burana-tokens.json"
DEFAULT_GLOSSARY = DICTIONARIES_DIR / "carmina-burana-glossary.json"
DEFAULT_SOURCES = DICTIONARIES_DIR / "sources"

# Kaikki raw dictionary dumps (English glosses). Place extracted .jsonl files here.
KAIKKI_FILES = {
    "la": "kaikki.org-dictionary-Latin.jsonl",
    "gmh": "kaikki.org-dictionary-MiddleHighGerman.jsonl",
    "fro": "kaikki.org-dictionary-OldFrench.jsonl",
}
# Also accept shorter names.
KAIKKI_ALIASES = {
    "la": ["kaikki-dictionary-Latin.jsonl", "Latin.jsonl", "la.jsonl"],
    "gmh": ["kaikki-dictionary-MiddleHighGerman.jsonl", "MiddleHighGerman.jsonl", "gmh.jsonl"],
    "fro": ["kaikki-dictionary-OldFrench.jsonl", "OldFrench.jsonl", "fro.jsonl"],
}

PUNCT_RE = re.compile(r"^[^\wÀ-ÖØ-öø-ÿĀ-žſÆæŒœ]+|[^\wÀ-ÖØ-öø-ÿĀ-žſÆæŒœ]+$", re.UNICODE)
WORD_CLEAN_RE = re.compile(r"[^\wÀ-ÖØ-öø-ÿĀ-žſÆæŒœ]", re.UNICODE)


def load_json(path: Path) -> Any:
    return json.loads(path.read_text(encoding="utf-8"))


def save_json(path: Path, data: Any) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(data, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")


def normalize_word(text: str, lang: str) -> str:
    """Normalize for lookup; keep original token in source data."""
    t = unicodedata.normalize("NFC", text or "")
    t = PUNCT_RE.sub("", t).lower()
    t = t.replace("’", "'").replace("'", "")
    if lang == "la":
        # medieval/orthographic normalization for matching
        t = t.replace("æ", "ae").replace("œ", "oe")
        t = t.replace("ae", "e").replace("oe", "e")
        t = t.replace("j", "i").replace("v", "u")
    elif lang == "gmh":
        t = t.replace("æ", "ae").replace("œ", "oe")
        t = t.replace("iu", "iu")  # keep
        t = t.replace("v", "u").replace("ſ", "s")
    elif lang == "fro":
        t = t.replace("ſ", "s")
    # strip any remaining non-letters for key (keep internal diacritics letters)
    t = WORD_CLEAN_RE.sub("", t)
    return t


def token_surface(text: str) -> str:
    t = unicodedata.normalize("NFC", text or "")
    return PUNCT_RE.sub("", t)


def iter_words(act: Dict[str, Any]) -> Iterable[Tuple[Dict[str, Any], Dict[str, Any], Dict[str, Any]]]:
    for scene in act.get("scenes", []):
        for line in scene.get("lines", []):
            for word in line.get("words", []):
                yield scene, line, word


def extract_tokens(act_paths: List[Path], out_path: Path) -> int:
    seen = {}
    sources = []
    work_id = None
    total = 0
    for act_path in act_paths:
        act = load_json(act_path)
        work_id = work_id or act.get("workId")
        sources.append(str(act_path.relative_to(ROOT)) if act_path.is_relative_to(ROOT) else str(act_path))
        for _scene, line, word in iter_words(act):
            lang = (line.get("lang") or "la").strip() or "la"
            surface = token_surface(word.get("text", ""))
            if not surface:
                continue
            norm = normalize_word(surface, lang)
            if not norm:
                continue
            total += 1
            key = f"{norm}|{lang}"
            if key not in seen:
                seen[key] = {
                    "key": key,
                    "word": norm,
                    "lang": lang,
                    "forms": sorted({surface.lower()}),
                    "count": 0,
                }
            else:
                forms = set(seen[key]["forms"])
                forms.add(surface.lower())
                seen[key]["forms"] = sorted(forms)
            seen[key]["count"] += 1
    payload = {
        "workId": work_id,
        "sourceActs": sources,
        "tokenCount": total,
        "uniqueCount": len(seen),
        "tokens": sorted(seen.values(), key=lambda x: (x["lang"], x["word"])),
    }
    save_json(out_path, payload)
    return len(seen)


def resolve_source_file(sources_dir: Path, lang: str) -> Optional[Path]:
    candidates = [KAIKKI_FILES[lang]] + KAIKKI_ALIASES.get(lang, [])
    for name in candidates:
        p = sources_dir / name
        if p.exists():
            return p
    return None


def extract_glosses(entry: Dict[str, Any], limit: int = 5) -> List[str]:
    glosses: List[str] = []
    for sense in entry.get("senses", []) or []:
        for g in sense.get("glosses", []) or []:
            if isinstance(g, str):
                gg = g.strip()
                if gg and gg not in glosses:
                    glosses.append(gg)
            if len(glosses) >= limit:
                return glosses
        # fallback to raw_glosses
        if len(glosses) < limit:
            for g in sense.get("raw_glosses", []) or []:
                if isinstance(g, str):
                    gg = g.strip()
                    if gg and gg not in glosses:
                        glosses.append(gg)
                if len(glosses) >= limit:
                    return glosses
    return glosses


def entry_matches(entry: Dict[str, Any], needle: str) -> Tuple[bool, Optional[str]]:
    word = (entry.get("word") or "").strip().lower()
    if word == needle:
        return True, "lemma"
    for form in entry.get("forms", []) or []:
        f = (form.get("form") or "").strip().lower()
        if f == needle:
            # form-of entries may indicate lemma
            return True, "form"
    return False, None


def pick_best_entry(entries: List[Dict[str, Any]]) -> Dict[str, Any]:
    # prefer lemma match over form match, prefer entries with senses/glosses
    def score(e: Dict[str, Any]) -> Tuple[int, int, int]:
        has_gloss = 1 if extract_glosses(e, 1) else 0
        has_pos = 1 if e.get("pos") else 0
        senses = len(e.get("senses") or [])
        return (has_gloss, has_pos, min(senses, 20))
    return sorted(entries, key=score, reverse=True)[0]


def lookup_tokens(tokens_path: Path, glossary_path: Path, sources_dir: Path) -> Dict[str, int]:
    tokens_payload = load_json(tokens_path)
    tokens: List[Dict[str, Any]] = tokens_payload.get("tokens", [])
    glossary: Dict[str, Any] = load_json(glossary_path) if glossary_path.exists() else {}

    by_lang: Dict[str, List[Dict[str, Any]]] = {}
    for t in tokens:
        by_lang.setdefault(t["lang"], []).append(t)

    stats = {"matched": 0, "needs_review": 0, "skipped_no_source": 0}
    for lang, lang_tokens in by_lang.items():
        source = resolve_source_file(sources_dir, lang)
        if not source:
            print(f"[lookup] No local source for lang={lang}. Place one of: {KAIKKI_FILES[lang]} (or aliases) in {sources_dir}")
            for t in lang_tokens:
                key = t["key"]
                entry = glossary.get(key) or {
                    "word": t["word"], "lang": lang, "base": "", "pos": "",
                    "dictGlosses": [], "literal": "", "note": "", "ipa": "", "status": "needs_review",
                }
                entry.setdefault("status", "needs_review")
                glossary[key] = entry
                stats["needs_review"] += 1
                stats["skipped_no_source"] += 1
            continue

        needles = {t["word"] for t in lang_tokens}
        # also try original surface forms (lowercased) for direct lemma hits
        for t in lang_tokens:
            for f in t.get("forms", []):
                needles.add(normalize_word(f, lang))

        found: Dict[str, List[Dict[str, Any]]] = {t["word"]: [] for t in lang_tokens}
        print(f"[lookup] Scanning {source.name} for {len(lang_tokens)} tokens ({lang})...")
        with source.open("r", encoding="utf-8") as fh:
            for line_no, line in enumerate(fh, 1):
                line = line.strip()
                if not line:
                    continue
                try:
                    obj = json.loads(line)
                except json.JSONDecodeError:
                    continue
                w = (obj.get("word") or "").strip().lower()
                if not w:
                    continue
                # quick reject
                if w not in needles:
                    # also check forms only when candidate is plausible by first char? skip for simplicity
                    matched_form = None
                    for form in obj.get("forms", []) or []:
                        f = (form.get("form") or "").strip().lower()
                        if f in needles:
                            matched_form = normalize_word(f, lang)
                            break
                    if not matched_form:
                        continue
                    # map form match to token keys
                    target_norms = {matched_form}
                else:
                    target_norms = {normalize_word(w, lang)}

                glosses = extract_glosses(obj)
                for norm in target_norms:
                    # find token(s) this corresponds to
                    for t in lang_tokens:
                        if t["word"] == norm or normalize_word(t["word"], lang) == norm:
                            found.setdefault(t["word"], []).append({
                                "word": obj.get("word"),
                                "pos": obj.get("pos"),
                                "glosses": glosses,
                                "etymology_text": (obj.get("etymology_text") or "")[:240] or None,
                                "source_match": "lemma" if w == t["word"] else "form",
                            })
                if line_no % 500000 == 0:
                    print(f"  ... {line_no} lines")

        for t in lang_tokens:
            key = t["key"]
            existing = glossary.get(key, {})
            candidates = found.get(t["word"], [])
            # dedupe candidates
            uniq = []
            seen_sig = set()
            for c in candidates:
                sig = (c.get("word"), c.get("pos"), tuple(c.get("glosses", [])[:3]))
                if sig in seen_sig:
                    continue
                seen_sig.add(sig)
                uniq.append(c)
            if uniq:
                best = pick_best_entry([
                    {"word": c.get("word"), "pos": c.get("pos"), "senses": [{"glosses": c.get("glosses", [])}]}
                    for c in uniq
                ])
                # find original candidate for best
                best_c = uniq[0]
                for c in uniq:
                    if c.get("word") == best.get("word") and c.get("pos") == best.get("pos"):
                        best_c = c
                        break
                merged = {
                    "word": t["word"],
                    "lang": lang,
                    "base": best_c.get("word") or existing.get("base") or "",
                    "pos": best_c.get("pos") or existing.get("pos") or "",
                    "dictGlosses": best_c.get("glosses") or existing.get("dictGlosses") or [],
                    "dictCandidates": uniq[:8],
                    "literal": existing.get("literal", ""),
                    "note": existing.get("note", ""),
                    "ipa": existing.get("ipa", ""),
                    "status": existing.get("status") if existing.get("status") in ("verified", "dict_matched") else "dict_matched",
                }
                # preserve manual verified fields
                if existing.get("status") == "verified":
                    for k in ("base", "pos", "literal", "note", "ipa"):
                        if existing.get(k):
                            merged[k] = existing[k]
                    merged["status"] = "verified"
                glossary[key] = merged
                stats["matched"] += 1
            else:
                if key not in glossary:
                    glossary[key] = {
                        "word": t["word"],
                        "lang": lang,
                        "base": "",
                        "pos": "",
                        "dictGlosses": [],
                        "literal": "",
                        "note": "",
                        "ipa": "",
                        "status": "needs_review",
                    }
                else:
                    glossary[key].setdefault("status", "needs_review")
                stats["needs_review"] += 1

    # keep deterministic order
    ordered = {k: glossary[k] for k in sorted(glossary.keys())}
    save_json(glossary_path, ordered)
    return stats

# -------------------- Ecclesiastical Latin IPA (rule-based, approximate) --------------------

LATIN_VOWELS = set("aeiouy")
LATIN_FRONT = set("eiy")  # includes y as front for c/g softening; ae/oe handled via 'e' after norm? we use original-ish

def latin_to_ipa(word: str) -> str:
    """Very small rule-based ecclesiastical (Italianate) Latin IPA.
    Input should be a surface token (punctuation stripped). Not a scholarly phonology engine;
    intended as a singing aid baseline. Marks uncertainty by keeping it simple.
    """
    w = unicodedata.normalize("NFC", word).lower()
    w = PUNCT_RE.sub("", w)
    if not w:
        return ""
    # normalize digraphs for processing while preserving some info
    w = w.replace("æ", "ae").replace("œ", "oe")
    # medieval spellings common in Carmina: keep as-is except j/v
    w = w.replace("j", "i").replace("v", "u")

    # token-level replacements
    # handle 'qu' and 'ngu'
    out: List[str] = []
    i = 0
    while i < len(w):
        ch = w[i]
        nxt = w[i + 1] if i + 1 < len(w) else ""
        nxt2 = w[i + 2] if i + 2 < len(w) else ""

        # digraphs
        if ch == "a" and nxt == "e":
            out.append("ɛ"); i += 2; continue
        if ch == "o" and nxt == "e":
            out.append("ɛ"); i += 2; continue
        if ch == "a" and nxt == "u":
            out.append("au"); i += 2; continue
        if ch == "e" and nxt == "u":
            out.append("eu"); i += 2; continue
        if ch == "c" and nxt == "h":
            out.append("k"); i += 2; continue
        if ch == "p" and nxt == "h":
            out.append("f"); i += 2; continue
        if ch == "t" and nxt == "h":
            out.append("t"); i += 2; continue
        if ch == "g" and nxt == "n":
            out.append("ɲ"); i += 2; continue
        if ch == "s" and nxt == "c" and nxt2 in ("e", "i", "y", "ae"[:1], "oe"[:1]):
            # sce/sci -> ʃe/ʃi
            # but need to be careful: treat as ʃ
            out.append("ʃ"); i += 2; continue
        if ch == "t" and nxt == "i" and nxt2 and nxt2 in "aeiouy" and (i == 0 or w[i-1] not in "stx"):
            # ti + vowel -> tsi (but not after s,t,x)
            out.append("tsi"); i += 2; continue
        if ch == "x":
            out.append("ks"); i += 1; continue

        # qu/ngu
        if ch == "q" and nxt == "u":
            out.append("kw"); i += 2; continue
        if ch == "g" and nxt == "u" and nxt2 in ("e", "i", "y"):
            out.append("gw"); i += 2; continue

        # c/g soft/hard before front vowels (also before ae/oe which became e? we handled ae/oe above)
        if ch == "c":
            if nxt in ("e", "i", "y"):
                out.append("tʃ")
            else:
                out.append("k")
            i += 1; continue
        if ch == "g":
            if nxt in ("e", "i", "y"):
                out.append("dʒ")
            else:
                out.append("g")
            i += 1; continue

        # consonants
        if ch == "h":
            # silent in ecclesiastical Latin (mihi -> mi); keep silent
            i += 1; continue
        if ch == "r":
            out.append("r"); i += 1; continue
        if ch == "z":
            out.append("dz"); i += 1; continue
        if ch == "y":
            out.append("i"); i += 1; continue

        # vowels (simple; no quantity marking)
        if ch == "a":
            out.append("a"); i += 1; continue
        if ch == "e":
            out.append("e"); i += 1; continue
        if ch == "i":
            # i consonantal before vowel at start or between vowels? simple: keep as i
            if nxt and nxt in LATIN_VOWELS and (i == 0 or (out and out[-1][-1] in "aeiouɛ")):
                out.append("j")
            else:
                out.append("i")
            i += 1; continue
        if ch == "o":
            out.append("o"); i += 1; continue
        if ch == "u":
            # u consonantal in some positions; simple heuristic
            prev_is_vowel = bool(out) and out[-1][-1] in "aeiouɛ"
            if nxt and nxt in LATIN_VOWELS and (i == 0 or prev_is_vowel) and not (i > 0 and w[i-1] == 'q'):
                out.append("w")
            else:
                out.append("u")
            i += 1; continue

        # default: pass through common consonants
        mapping = {
            "b": "b", "d": "d", "f": "f", "k": "k", "l": "l", "m": "m",
            "n": "n", "p": "p", "s": "s", "t": "t",
        }
        out.append(mapping.get(ch, ch))
        i += 1

    ipa = "".join(out)
    # small cleanups
    ipa = ipa.replace("ii", "iː").replace("uu", "uː")
    if ipa:
        ipa = f"/{ipa}/"
    return ipa


# -------------------- Apply --------------------

def should_fill(existing: str, new_value: str) -> bool:
    if not new_value:
        return False
    if not existing:
        return True
    return False


def apply_glossary(act_path: Path, glossary_path: Path, out_path: Optional[Path] = None, dry_run: bool = False) -> Dict[str, int]:
    act = load_json(act_path)
    glossary: Dict[str, Any] = load_json(glossary_path) if glossary_path.exists() else {}
    stats = {"words": 0, "filled": 0, "ipa_filled": 0, "skipped_no_entry": 0, "kept_manual": 0}

    for _scene, line, word in iter_words(act):
        lang = (line.get("lang") or "la").strip() or "la"
        surface = token_surface(word.get("text", ""))
        norm = normalize_word(surface, lang)
        if not norm:
            continue
        stats["words"] += 1
        key = f"{norm}|{lang}"
        entry = glossary.get(key)

        # IPA: Latin rule-based (allowed), gmh/fro only from verified glossary ipa.
        existing_ipa = (word.get("ipa") or "").strip()
        if not existing_ipa:
            if lang == "la":
                ipa = latin_to_ipa(surface)
                if ipa:
                    word["ipa"] = ipa
                    word["ipaSource"] = "rule-la-ecclesiastical"
                    stats["ipa_filled"] += 1
            elif entry and entry.get("status") == "verified" and (entry.get("ipa") or "").strip():
                word["ipa"] = entry["ipa"].strip()
                word["ipaSource"] = "glossary-verified"
                stats["ipa_filled"] += 1
        else:
            # don't overwrite
            pass

        if not entry:
            stats["skipped_no_entry"] += 1
            continue

        status = entry.get("status")
        if status not in ("verified", "dict_matched"):
            # needs_review: do not apply semantic fields
            stats["skipped_no_entry"] += 1
            continue

        # fill only empty fields; never invent literal meaning
        changed = False
        for field in ("base", "pos", "literal", "note"):
            new_val = (entry.get(field) or "").strip() if isinstance(entry.get(field), str) else entry.get(field)
            if not new_val:
                continue
            old = word.get(field)
            old_str = (old or "").strip() if isinstance(old, str) else old
            if should_fill(old_str if isinstance(old_str, str) else "", new_val if isinstance(new_val, str) else ""):
                word[field] = new_val
                changed = True
            elif old_str:
                stats["kept_manual"] += 1
        # also carry ipa from verified entry if missing (verified may override rule when missing)
        if status == "verified":
            ipa = (entry.get("ipa") or "").strip()
            if ipa and not (word.get("ipa") or "").strip():
                word["ipa"] = ipa
                word["ipaSource"] = "glossary-verified"
                stats["ipa_filled"] += 1
                changed = True

        if changed:
            stats["filled"] += 1

    target = out_path or act_path
    if not dry_run:
        save_json(target, act)
    return stats


# -------------------- Glossary template / init --------------------

def init_glossary(tokens_path: Path, glossary_path: Path) -> int:
    tokens_payload = load_json(tokens_path)
    tokens = tokens_payload.get("tokens", [])
    glossary: Dict[str, Any] = load_json(glossary_path) if glossary_path.exists() else {}
    added = 0
    for t in tokens:
        key = t["key"]
        if key in glossary:
            continue
        glossary[key] = {
            "word": t["word"],
            "lang": t["lang"],
            "base": "",
            "pos": "",
            "dictGlosses": [],
            "literal": "",
            "note": "",
            "ipa": "",
            "status": "needs_review",
        }
        added += 1
    ordered = {k: glossary[k] for k in sorted(glossary.keys())}
    save_json(glossary_path, ordered)
    return added


# -------------------- CLI --------------------

def resolve_act_paths(args: argparse.Namespace) -> List[Path]:
    if args.all_acts:
        return DEFAULT_ACTS
    if args.act:
        acts = args.act if isinstance(args.act, list) else [args.act]
        return [p if p.is_absolute() else (ROOT / p) for p in acts]
    return [DEFAULT_ACT]


def build_parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(description="Enrich Carmina Burana act JSON with dictionary-backed glosses and Latin IPA.")
    p.add_argument("--act", type=Path, action="append", help="Path to act JSON (repeatable). Default: act1.json")
    p.add_argument("--all-acts", action="store_true", help="Use act1+act2+act3 for Carmina Burana")
    p.add_argument("--tokens", type=Path, default=DEFAULT_TOKENS, help="Path to tokens JSON")
    p.add_argument("--glossary", type=Path, default=DEFAULT_GLOSSARY, help="Path to glossary JSON")
    p.add_argument("--sources", type=Path, default=DEFAULT_SOURCES, help="Directory with Kaikki JSONL sources")
    p.add_argument("--extract", action="store_true", help="Extract unique normalized tokens from act(s)")
    p.add_argument("--init-glossary", action="store_true", help="Create missing glossary entries from tokens (status=needs_review)")
    p.add_argument("--lookup", action="store_true", help="Lookup tokens in local Kaikki JSONL sources and update glossary")
    p.add_argument("--apply", action="store_true", help="Apply glossary/rule IPA to act JSON(s)")
    p.add_argument("--dry-run", action="store_true", help="Do not write act JSON on --apply")
    p.add_argument("--all", action="store_true", help="Run extract + init-glossary + lookup + apply")
    return p


def main(argv: Optional[List[str]] = None) -> int:
    args = build_parser().parse_args(argv)
    act_paths = resolve_act_paths(args)
    tokens = args.tokens if args.tokens.is_absolute() else (ROOT / args.tokens)
    glossary = args.glossary if args.glossary.is_absolute() else (ROOT / args.glossary)
    sources = args.sources if args.sources.is_absolute() else (ROOT / args.sources)

    if not any([args.extract, args.init_glossary, args.lookup, args.apply, args.all]):
        print("No action specified. Use --extract/--init-glossary/--lookup/--apply or --all.")
        return 2

    if args.all or args.extract:
        n = extract_tokens(act_paths, tokens)
        print(f"[extract] unique tokens: {n} -> {tokens}")

    if args.all or args.init_glossary:
        if not tokens.exists():
            print(f"[init-glossary] tokens file missing: {tokens}. Run --extract first.", file=sys.stderr)
            return 2
        added = init_glossary(tokens, glossary)
        print(f"[init-glossary] added: {added} -> {glossary}")

    if args.all or args.lookup:
        if not tokens.exists():
            print(f"[lookup] tokens file missing: {tokens}. Run --extract first.", file=sys.stderr)
            return 2
        stats = lookup_tokens(tokens, glossary, sources)
        print(f"[lookup] {stats} -> {glossary}")
        missing = [lang for lang in ("la", "gmh", "fro") if not resolve_source_file(sources, lang)]
        if missing:
            print("[lookup] Missing local Kaikki JSONL sources for: " + ", ".join(missing))
            print("         Download/extract into:")
            for lang in missing:
                print(f"           - {sources / KAIKKI_FILES[lang]}")
            print("         Source: https://kaikki.org/dictionary/rawdata.html (Wiktextract raw JSONL)")

    if args.all or args.apply:
        for act in act_paths:
            stats = apply_glossary(act, glossary, dry_run=args.dry_run)
            mode = "dry-run" if args.dry_run else "written"
            print(f"[apply:{mode}] {stats} -> {act}")

    return 0


if __name__ == "__main__":
    raise SystemExit(main())
