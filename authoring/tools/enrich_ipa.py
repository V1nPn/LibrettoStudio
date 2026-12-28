#!/usr/bin/env python3
"""Збагачення лібрето: IPA, лема, частина мови, український переклад.

Приклади:

    # Пілот: 20 слів і 10 рядків з другої дії
    python3 authoring/tools/enrich_ipa.py --opera gounod-faust --act 2 --limit 20 --line-limit 10

    # Уся опера (NLLB завантажиться один раз, далі працює кеш)
    python3 authoring/tools/enrich_ipa.py --opera gounod-faust

    # Лише перевірити наявні дані й оновити звіт
    python3 authoring/tools/enrich_ipa.py --opera gounod-faust --translator none --dry-run

Кеш: authoring/data/cache/enrich/<opera>/
Звіт: authoring/data/review_report.json і authoring/data/review_report.md
"""

from __future__ import annotations

import argparse
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

from libretto_enrich.pipeline import EnrichmentPipeline  # noqa: E402


def parse_acts(value: str | None) -> set[int] | None:
    if not value:
        return None
    result: set[int] = set()
    for part in value.replace(" ", "").split(","):
        if not part:
            continue
        if "-" in part:
            start, end = part.split("-", 1)
            result.update(range(int(start), int(end) + 1))
        else:
            result.add(int(part))
    return result or None


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        description="IPA + лема + POS + український переклад для лібрето Libretto Studio"
    )
    parser.add_argument("--opera", required=True, help="ID опери з data/catalog.json")
    parser.add_argument("--act", help="Дії: 2, 1,3 або 1-4")
    parser.add_argument("--target", default="uk", help="Мова перекладу (uk, en, de)")
    parser.add_argument(
        "--translator",
        choices=["auto", "nllb", "argos", "mymemory", "none"],
        default="auto",
        help="Двигун перекладу",
    )
    parser.add_argument(
        "--model",
        default="facebook/nllb-200-distilled-600M",
        help="Назва моделі NLLB",
    )
    parser.add_argument("--device", default="auto", help="cpu, cuda, mps або auto")
    parser.add_argument("--batch-size", type=int, default=8)
    parser.add_argument("--limit", type=int, default=None, help="Скільки унікальних слів обробити")
    parser.add_argument("--line-limit", type=int, default=None, help="Скільки рядків перекласти")
    parser.add_argument("--force", action="store_true", help="Перезаписати заповнені поля")
    parser.add_argument("--refresh-cache", action="store_true", help="Ігнорувати кеш")
    parser.add_argument("--dry-run", action="store_true", help="Нічого не записувати в дані")
    parser.add_argument("--no-words", action="store_true", help="Не обробляти слова")
    parser.add_argument("--no-lines", action="store_true", help="Не перекладати рядки")
    parser.add_argument("--quiet", action="store_true")
    parser.add_argument("--report-json", type=Path, default=None)
    parser.add_argument("--report-md", type=Path, default=None)
    args = parser.parse_args(argv)

    pipeline = EnrichmentPipeline(
        opera_id=args.opera,
        acts=parse_acts(args.act),
        translator=args.translator,
        target=args.target,
        model=args.model,
        device=args.device,
        batch_size=args.batch_size,
        limit=args.limit,
        line_limit=args.line_limit,
        force=args.force,
        refresh_cache=args.refresh_cache,
        dry_run=args.dry_run,
        do_words=not args.no_words,
        do_lines=not args.no_lines,
        report_json=args.report_json,
        report_md=args.report_md,
        quiet=args.quiet,
    )
    pipeline.run()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
