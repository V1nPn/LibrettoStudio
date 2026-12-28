#!/usr/bin/env python3
"""Merge a bilingual Figaro libretto txt into act*.json line meanings.

The source txt alternates Italian and Ukrainian blocks.  Each Italian
utterance is matched against ``sourceText`` in data/mozart-figaro/act*.json
and its Ukrainian counterpart is split across the corresponding lines.

Only ``meaning`` is changed.  Line ids, source text, words, speakers and
piece metadata are left untouched.

Usage:
    python3 authoring/tools/apply_full_translation.py /path/to/translation.txt [--dry-run]
"""

import argparse
import json
import re
import sys
import unicodedata
from collections import Counter, defaultdict
from pathlib import Path

from paths import RUNTIME_DATA  # noqa: E402

ACTS_DIR = RUNTIME_DATA / 'mozart-figaro'
ACT_FILES = [ACTS_DIR / f'act{i}.json' for i in range(1, 5)]

RE_IT_ACT = re.compile(r'^ATTO\s+([IVX]+)\b', re.I)
RE_IT_SCENE = re.compile(r'^SCENA\s+([IVX]+)\b', re.I)
RE_UK_ACT = re.compile(r'^ДІЯ\s+([IVX]+)\b', re.I)
RE_UK_SCENE = re.compile(r'^СЦЕНА\s+([IVX]+)\b', re.I)
RE_SECTION = re.compile(
    r'^(RECITATIVO|ARIA|ARIOSO|DUETTO|DUETTINO|TERZETTO|QUARTETTO|SESTETTO|CORO|FINALE|CANTATA|CAVATINA)\b',
    re.I,
)
CONNECTORS = {'e', 'ed', 'et', 'and', 'та', 'і', 'й', 'and', 'und'}
SPEAKER_WORDS = {
    'FIGARO', 'FIGAR', 'SUSANNA', 'SUSANN', 'CONTE', 'CONT', 'CONTESSA',
    'CHERUBINO', 'CHERUBIN', 'BASILIO', 'BARTOLO', 'MARCELLINA', 'ANTONIO',
    'CURZIO', 'BARBARINA', 'TUTTI', 'CORO', 'DUE', 'DONNE', 'CONTADINELLE',
    'ГРАФ', 'ГРАФИНЯ', 'ФІГАРО', 'ФІГАР', 'СЮЗАННА', 'СЮЗАНН', 'КЕРУБІНО',
    'КЕРУБІН', 'БАЗІЛІО', 'БАРТОЛО', 'МАРСЕЛІНА', 'АНТОНІО', 'КУРЦІО',
    'БАРБАРІНА', 'УСІ', 'ДВІ', 'ЖІНКИ',
}
CANON_SPEAKER = {
    'FIGAR': 'FIGARO', 'ФІГАР': 'FIGARO', 'SUSANN': 'SUSANNA',
    'СЮЗАНН': 'SUSANNA', 'CONT': 'CONTE', 'ГРАФ': 'CONTE',
    'ГРАФИНЯ': 'CONTESSA', 'CHERUBIN': 'CHERUBINO', 'КЕРУБІН': 'CHERUBINO',
    'БАЗІЛІО': 'BASILIO', 'БАРТОЛО': 'BARTOLO', 'МАРСЕЛІНА': 'MARCELLINA',
    'АНТОНІО': 'ANTONIO', 'КУРЦІО': 'CURZIO', 'БАРБАРІНА': 'BARBARINA',
    'УСІ': 'TUTTI', 'ДВІ': 'DUE', 'ЖІНКИ': 'DONNE',
}


def roman_to_int(value):
    values = {'I': 1, 'V': 5, 'X': 10, 'L': 50, 'C': 100, 'D': 500, 'M': 1000}
    total = 0
    previous = 0
    for char in reversed(str(value).upper()):
        current = values.get(char, 0)
        total += current if current >= previous else -current
        previous = max(previous, current)
    return total


def canon_speakers(label):
    words = set()
    for raw in re.findall(r"[A-Za-zÀ-ÿА-Яа-яІЇЄҐіїєґ']+", label.upper()):
        word = CANON_SPEAKER.get(raw, raw)
        if word in SPEAKER_WORDS or word in {'IL', 'LA', 'DON', 'ED', 'TUTTI'}:
            words.add(word)
    return words


def speaker_compatible(a, b):
    sa, sb = canon_speakers(a), canon_speakers(b)
    if not sa or not sb:
        return True
    return bool(sa & sb)


def is_cyrillic(text):
    return any('\u0400' <= ch <= '\u04ff' for ch in text)


def normalize(text):
    text = unicodedata.normalize('NFKC', str(text or ''))
    text = (text.replace('’', "'").replace('‘', "'")
                .replace('“', '"').replace('”', '"')
                .replace('«', '"').replace('»', '"')
                .replace('…', '...').replace('—', '-').replace('–', '-'))
    text = re.sub(r'\s+', ' ', text).strip().lower()
    text = text.strip(' .,;:!?-\u2013\u2014')
    return text


def normalize_keep_edges(text):
    text = unicodedata.normalize('NFKC', str(text or ''))
    text = (text.replace('’', "'").replace('‘', "'")
                .replace('“', '"').replace('”', '"')
                .replace('«', '"').replace('»', '"')
                .replace('…', '...').replace('—', '-').replace('–', '-'))
    return re.sub(r'\s+', ' ', text).strip().lower()


def split_speaker(line):
    """Return (label, rest) when line begins with an uppercase speaker label."""
    stripped = line.strip()
    if not stripped or stripped.startswith('(') or stripped.startswith('-'):
        return None
    if RE_IT_ACT.match(stripped) or RE_IT_SCENE.match(stripped):
        return None
    if RE_UK_ACT.match(stripped) or RE_UK_SCENE.match(stripped):
        return None
    if RE_SECTION.match(stripped):
        return None

    tokens = stripped.split()
    label_tokens = []
    for index, token in enumerate(tokens):
        core = token.strip(',.;:()[]')
        letters = [ch for ch in core if ch.isalpha()]
        if not letters:
            break
        upper_ratio = sum(ch.isupper() for ch in letters) / len(letters)
        previous = label_tokens[-1] if label_tokens else ''
        allowed = (
            index == 0
            or token.lower() in CONNECTORS
            or core.lower() in CONNECTORS
            or previous.endswith(',')
            or core.upper() in SPEAKER_WORDS
            or (core.upper() in {'IL', 'LA', 'DON'} and previous.lower() in CONNECTORS)
        )
        is_connector = token.lower() in CONNECTORS or core.lower() in CONNECTORS
        if not allowed or (upper_ratio < 0.8 and not is_connector):
            break
        label_tokens.append(token)

    label = ' '.join(label_tokens).strip(' ,')
    if not label or not (canon_speakers(label) & SPEAKER_WORDS):
        return None
    rest = ' '.join(tokens[len(label_tokens):]).strip()
    return label, rest


def parse_blocks(text):
    lines = text.replace('\r\n', '\n').replace('\r', '\n').split('\n')
    blocks = []
    act = scene = ''
    current = None
    stage_open = False

    def finish():
        nonlocal current
        if current is not None:
            blocks.append(current)
            current = None

    for raw in lines:
        line = raw.strip()
        if not line:
            continue
        match = RE_IT_ACT.match(line) or RE_UK_ACT.match(line)
        if match:
            finish()
            act = roman_to_int(match.group(1))
            scene = ''
            continue
        match = RE_IT_SCENE.match(line) or RE_UK_SCENE.match(line)
        if match:
            finish()
            scene = roman_to_int(match.group(1))
            continue
        if RE_SECTION.match(line) or set(line) <= set('-—– '):
            continue

        speaker = split_speaker(line)
        if speaker:
            label, rest = speaker
            lang = 'uk' if is_cyrillic(label) else 'it'
            previous_label = current['speaker'] if current else ''
            continuation = bool(
                current
                and current['lang'] == lang
                and not current['lines']
                and not current['stage']
                and re.search(r'(?:,|ed|e|та|і|й)$', previous_label.strip(), re.I)
            )
            if continuation:
                current['speaker'] = f'{previous_label} {label}'
            else:
                finish()
                current = {
                    'lang': lang,
                    'act': act,
                    'scene': scene,
                    'speaker': label,
                    'stage': [],
                    'lines': [],
                }
            line = rest
            stage_open = False

        if current is None:
            continue

        while line and (stage_open or line.startswith('(')):
            if ')' in line:
                stage_part, line = line.split(')', 1)
                current['stage'].append(stage_part + ')')
                stage_open = False
                line = line.strip()
            else:
                current['stage'].append(line)
                stage_open = True
                line = ''
        if line:
            current['lines'].append(line)

    finish()
    return blocks


def pair_blocks(blocks):
    pairs = []
    pending = []
    previous_lang = 'it'
    for block in blocks:
        if block['lang'] == 'it':
            if previous_lang == 'uk' and pending:
                pairs.append({'unpaired_it': pending})
                pending = []
            pending.append(block)
            previous_lang = 'it'
        else:
            if pending:
                pairs.append({'it': pending.pop(0), 'uk': block})
            else:
                pairs.append({'unpaired_uk': block})
            previous_lang = 'uk'
    if pending:
        pairs.append({'unpaired_it': pending})
    return pairs


def italian_lines(block):
    result = []
    for line in block['lines']:
        for part in line.split('—-'):
            part = part.strip()
            if part and not RE_SECTION.match(part):
                result.append(part)
    return result


def load_app_lines():
    entries = []
    for path in ACT_FILES:
        data = json.loads(path.read_text(encoding='utf-8'))
        act_index = data.get('actIndex')
        for scene in data.get('scenes', []):
            scene_id = scene.get('id', '')
            scene_match = re.search(r'-sc(\d+)$', scene_id)
            scene_number = int(scene_match.group(1)) if scene_match else 0
            for line in scene.get('lines', []):
                entries.append({
                    'path': path,
                    'data': data,
                    'scene': scene,
                    'act': act_index,
                    'sceneNumber': scene_number,
                    'line': line,
                    'key': normalize(line.get('sourceText')),
                })
    return entries


def find_match(block, entries, index):
    wanted_lines = [line for line in italian_lines(block) if normalize(line)]
    wanted = normalize_keep_edges(' '.join(wanted_lines))
    if not wanted:
        return None, 'empty'

    scene_entries = entries
    if block['act'] and block['scene']:
        scene_entries = [
            e for e in entries
            if e['act'] == block['act'] and e['sceneNumber'] == block['scene']
        ]
    if not scene_entries:
        scene_entries = entries

    first_word = wanted.split(' ', 1)[0][:6]
    starts = []
    if first_word:
        starts = index.get(first_word, [])
    pool = [(i, entries[i]) for i in starts] if starts else list(enumerate(entries))
    # Prefer the heading scene, but keep the global pool as a fallback.
    pool = [(i, e) for i, e in pool if e in scene_entries] or pool

    matches = []
    for position, entry in pool:
        accumulated = ''
        for offset in range(0, 24):
            candidate = entries[position + offset:position + offset + 1]
            if not candidate:
                break
            accumulated = normalize_keep_edges(
                (accumulated + ' ' + candidate[0]['line'].get('sourceText', '')).strip()
            )
            if not accumulated:
                continue
            if not wanted.startswith(accumulated):
                break
            if accumulated == wanted:
                matches.append(entries[position:position + offset + 1])
                break

    if matches:
        compatible = [
            m for m in matches
            if any(speaker_compatible(block['speaker'], e['line'].get('speakerLabel', '')) for e in m)
        ]
        if compatible:
            matches = compatible
        if len(matches) == 1:
            return matches[0], 'exact-scene' if pool is scene_entries else 'exact'
        return matches[0], 'ambiguous'

    # Fallback: match single lines whose text is identical.
    single = [e for e in scene_entries if e['key'] == normalize(wanted)]
    compatible = [e for e in single if speaker_compatible(block['speaker'], e['line'].get('speakerLabel', ''))]
    if len(compatible) == 1:
        return [compatible[0]], 'exact-single'
    if compatible:
        return [compatible[0]], 'ambiguous'
    return None, 'no-match'


def split_translation(block, count, weights=None):
    text_lines = [line.strip() for line in block['lines'] if line.strip()]
    text = ' '.join(text_lines)
    if count <= 0:
        return []
    if count == 1:
        return [text]

    if len(text_lines) == count:
        return text_lines

    def split_on(pattern, segments):
        result = []
        for segment in segments:
            result.extend(part.strip() for part in re.split(pattern, segment) if part.strip())
        return result

    segments = [text]
    for pattern in (
        r'(?<=[.!?…])\s+(?=\S)',
        r';\s+',
        r',\s+',
    ):
        segments = split_on(pattern, segments)
        if len(segments) >= count:
            break

    if len(segments) == count:
        return segments
    if len(segments) < count:
        return [text] + [''] * (count - 1)

    # Merge fine-grained clauses into count groups, guided by the length of
    # the corresponding Italian/app lines when available.
    weights = list(weights or [1] * count)
    total_weight = sum(weights) or count
    boundaries = []
    running = 0
    for weight in weights[:-1]:
        running += weight
        group_index = len(boundaries)
        remaining_after = count - group_index - 1
        limit = len(segments) - remaining_after
        value = max(group_index + 1, round(running / total_weight * len(segments)))
        boundaries.append(min(limit, value))
    boundaries.append(len(segments))

    merged = []
    start = 0
    for end in boundaries:
        merged.append(' '.join(segments[start:end]))
        start = end
    return merged[:count]


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('txt', type=Path, help='bilingual translation txt file')
    parser.add_argument('--dry-run', action='store_true', help='report only, do not write')
    args = parser.parse_args()

    text = args.txt.read_text(encoding='utf-8-sig')
    blocks = parse_blocks(text)
    entries = load_app_lines()
    index = defaultdict(list)
    for position, entry in enumerate(entries):
        if entry['key']:
            index[entry['key']].append(position)
            index[entry['key'].split(' ', 1)[0][:6]].append(position)

    changed = Counter()
    modes = Counter()
    problems = []
    seen = set()

    for pair in pair_blocks(blocks):
        if 'unpaired_uk' in pair:
            problems.append(('unpaired-uk', pair['unpaired_uk']))
            continue
        if 'unpaired_it' in pair:
            for block in pair['unpaired_it']:
                problems.append(('unpaired-it', block))
            continue

        it_block, uk_block = pair['it'], pair['uk']
        matched, mode = find_match(it_block, entries, index)
        modes[mode] += 1
        if matched is None:
            problems.append((f'match-{mode}', it_block))
            continue
        weights = [len(str(entry['line'].get('sourceText', '')).split()) for entry in matched]
        parts = split_translation(uk_block, len(matched), weights)
        if len(parts) == 1 and len(matched) > 1:
            modes['fallback-one-line'] += 1
        for entry, translated in zip(matched, parts):
            if not translated:
                continue
            line = entry['line']
            marker = (line.get('id'), line.get('meaning'))
            if translated != line.get('meaning'):
                line['meaning'] = translated
                changed[entry['act']] += 1
                seen.add(marker)

    print(f'Parsed blocks: {len(blocks)}; matched mode counts: {dict(modes)}')
    print(f'Updated lines by act: {dict(sorted(changed.items()))}; total: {sum(changed.values())}')
    print(f'Problems: {len(problems)}')
    for kind, block in problems[:40]:
        first = next(iter(italian_lines(block)), block['speaker'])
        print(f'  {kind:16s} {block["act"]}:{block["scene"]} {block["speaker"][:28]:28s} {first[:70]}')
    if len(problems) > 40:
        print(f'  ... and {len(problems) - 40} more')

    if args.dry_run:
        print('Dry run: no files written.')
        return 0

    for path in ACT_FILES:
        data = next(entry['data'] for entry in entries if entry['path'] == path)
        path.write_text(json.dumps(data, ensure_ascii=False, indent=2) + '\n', encoding='utf-8')
        print(f'Wrote {path.name}: {changed.get(data.get("actIndex"), 0)} lines')
    return 0


if __name__ == '__main__':
    sys.exit(main())
