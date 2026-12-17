# Libretto Studio

Статичний PWA-підстрочник опер: каталог, читання за сценами, фільтри за партіями,
картка слова з IPA/перекладом. Без бандлера — нативні ES-модулі, дані лежать у `data/`.

## Походження даних

Важливо розрізняти **оригінальний текст** і **наші шари даних**.

### Що взято з джерела

Тільки текст мовою оригіналу:

- `lines[].sourceText` — рядок лібрето як у джерелі;
- `lines[].words[].text` — токени того самого рядка (іноді розділяємо вручну, наприклад `Bravo,signor` → `Bravo,` + `signor`, але `sourceText` лишається недоторканим);
- для опер — імена учасників/ремарки/номери, які трапляються в джерелі.

Джерело фіксується в `data/imports/<opera-id>/spec.json` і `data/imports/<opera-id>/review.md`
(наприклад, `mozart-figaro` і `gounod-faust` — `impresario.ch`). Для камерних творів
оригінальний текст лежить безпосередньо в `data/imports/<work-id>/spec.json`.

Імпортер (`tools/import_libretto.py`) створює рядок із **порожніми** полями
`meaning`, `ipa`, `literal`, `base`, `pos`, `note` — жодного перекладу чи транскрипції
з джерела не береться.

### Що є нашим (не з джерела лібрето)

- `lines[].meaning` — український переклад рядка;
- `words[].literal`, `ipa`, `base`, `pos`, `note` — підстрочний переклад, IPA, лема, частина мови, примітки;
- українські назви творів, партій, forms/розділів, переклад ремарок, підписи інтерфейсу.

Ці поля заповнює пайплайн `tools/enrich_ipa.py` (`tools/libretto_enrich/`):

| Шар | Як отримуємо | Кеш |
|---|---|---|
| IPA | WikiPron + `espeak-ng` (`phonetics.py`) | `data/cache/enrich/<id>/ipa.json` |
| Лема / POS / примітки | морфологічний аналізатор + куровані таблиці (`morphology.py`, `curated_de.py`) | `data/cache/enrich/<id>/morphology.json` |
| Переклад рядків і слів | куровані словники + машинний переклад NLLB-200 (локально), Argos або MyMemory (`translate.py`) | `data/cache/enrich/<id>/translations-*-uk.json` |
| Українські ремарки | `tools/translate_stage_directions.py` | — |

Переклад отже є **згенерованим/курованим проєктом**, а не частиною оригінального
лібрето; він може уточнюватися вручну. Після повторного імпорту або зміни текстів
кеш і збагачення треба оновлювати окремо — сам імпорт ці поля не заповнює.

Приклади відтворення:

```bash
python3 tools/import_libretto.py parse --spec data/imports/mozart-figaro/spec.json
python3 tools/import_libretto.py apply --spec data/imports/mozart-figaro/spec.json
python3 tools/enrich_ipa.py --opera mozart-figaro --dry-run
python3 tools/enrich_ipa.py --opera mozart-figaro
```
