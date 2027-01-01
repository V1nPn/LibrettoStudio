# Авторський пайплайн Libretto Studio

Тут живуть інструменти й матеріали, потрібні лише для підготовки даних:
парсер лібрето, збагачення IPA/перекладами, озвучення, QA-сканери та їхні
кеші/бекапи. Застосунок читалки їх не імпортує й не використовує.

- `tools/` — Python-скрипти та пакет `libretto_enrich/`.
- `data/` — авторські матеріали: `imports/`, `dictionaries/`, `i18n/`,
  `review_report.*`, `imports_source_faust.html`, а також локальні
  `cache/` і `.backups/` (не трекаються git).
- Рантайм-дані застосунку лежать у корені репозиторію: `../data/` (`catalog.json`,
  `audio/`, файли дій опер і камерних творів). Скрипти читають/оновлюють їх саме там.

## Локальний запуск читалки

Для перегляду застосунку локально (і з телефона в тій самій мережі):

```bash
python3 authoring/tools/serve.py 8765
```

Сервер слухає `0.0.0.0` (доступний і через `127.0.0.1`, і за LAN-IP) та віддає файли
з `Cache-Control: no-store`, щоб після правок браузер не змішував старі й нові
JS-модулі. Звичайний `python3 -m http.server` цього не робить: він може слухати лише
одну адресу, а його HTTP-кеш інколи лишає старі модулі.

## Походження даних

Важливо розрізняти **оригінальний текст** і **наші шари даних**.

### Що взято з джерела

Тільки текст мовою оригіналу:

- `lines[].sourceText` — рядок лібрето як у джерелі;
- `lines[].words[].text` — токени того самого рядка (іноді розділяємо вручну, наприклад `Bravo,signor` → `Bravo,` + `signor`, але `sourceText` лишається недоторканим);
- для опер — імена учасників/ремарки/номери, які трапляються в джерелі.

Джерело фіксується в `authoring/data/imports/<opera-id>/spec.json` і
`authoring/data/imports/<opera-id>/review.md`:
для `mozart-figaro` це `www.librettidopera.it` (шапка видання: *LE NOZZE DI FIGARO,
KV 492, Commedia per musica, testi di Lorenzo Da Ponte, musiche di Wolfgang Amadeus
Mozart, prima esecuzione 1 maggio 1786, Vienna*), для `gounod-faust` — `opera-guide.ch` (архівний кеш сторінки KernKonzepte).
Для камерних творів оригінальний текст лежить безпосередньо в
`authoring/data/imports/<work-id>/spec.json`.

Примітка про поточний стан репо: кеш `authoring/data/imports/mozart-figaro/source.html`
має canonical `opera-guide.ch/.../libretto/it/` — тобто саме цю сторінку зараз
запарсено в дані. Посилання в метаданих приведено до `librettidopera.it`, яке
автор проєкту вказує як вихідне джерело тексту (це публічний текст Да Понте,
тому редакції різних сайтів можуть збігатися). Для повторного імпорту треба
спершу оновити кеш (`fetch --force`), інакше парсер візьме стару сторінку
з `source.html`.

Імпортер (`authoring/tools/import_libretto.py`) створює рядок із **порожніми** полями
`meaning`, `ipa`, `literal`, `base`, `pos`, `note` — жодного перекладу чи транскрипції
з джерела не береться.

### Що є нашим (не з джерела лібрето)

- `lines[].meaning` — український переклад рядка;
- `words[].literal`, `ipa`, `base`, `pos`, `note`, `fact` — підстрочний переклад, IPA, лема, частина мови, примітки та цікавий факт про слово;
- українські назви творів, партій, forms/розділів, переклад ремарок, підписи інтерфейсу.

Ці поля заповнює пайплайн `authoring/tools/enrich_ipa.py` (`authoring/tools/libretto_enrich/`):

| Шар | Як отримуємо | Кеш |
|---|---|---|
| IPA | WikiPron + `espeak-ng` (`phonetics.py`) | `authoring/data/cache/enrich/<id>/ipa.json` |
| Лема / POS / примітки | морфологічний аналізатор + куровані таблиці (`morphology.py`, `curated_de.py`) | `authoring/data/cache/enrich/<id>/morphology.json` |
| Переклад рядків і слів | куровані словники + машинний переклад NLLB-200 (локально), Argos або MyMemory (`translate.py`) | `authoring/data/cache/enrich/<id>/translations-*-uk.json` |
| Українські ремарки | `authoring/tools/translate_stage_directions.py` | `authoring/data/i18n/` + `authoring/data/cache/enrich/stage-directions/` |

Переклад отже є **згенерованим/курованим проєктом**, а не частиною оригінального
лібрето; він може уточнюватися вручну. Після повторного імпорту або зміни текстів
кеш і збагачення треба оновлювати окремо — сам імпорт ці поля не заповнює.

Приклади відтворення:

```bash
python3 authoring/tools/import_libretto.py parse --spec authoring/data/imports/mozart-figaro/spec.json
python3 authoring/tools/import_libretto.py apply --spec authoring/data/imports/mozart-figaro/spec.json
python3 authoring/tools/enrich_ipa.py --opera mozart-figaro --dry-run
python3 authoring/tools/enrich_ipa.py --opera mozart-figaro
```

## Інструменти

| Інструмент | Призначення |
|---|---|
| `authoring/tools/serve.py` | локальний сервер для перегляду читалки без кешу |
| `authoring/tools/import_libretto.py` | імпорт опер: fetch/parse/review/apply |
| `authoring/tools/import_chamber.py` | імпорт камерних творів із `spec.json` |
| `authoring/tools/enrich_ipa.py` | IPA, морфологія, переклади, звіт |
| `authoring/tools/enrich_carmina.py` | збагачення Carmina Burana за словниками |
| `authoring/tools/translate_stage_directions.py` | переклад сценічних ремарок |
| `authoring/tools/apply_full_translation.py` | накладання повного перекладу Figaro |
| `authoring/tools/fix_translation_issues.py` | куровані виправлення перекладів |
| `authoring/tools/generate_audio.py` | озвучення та `data/audio/manifest.json` |
| `authoring/tools/scan_joined_words.py` | QA: злиплі токени |
| `authoring/tools/scan_translation_issues.py` | QA: проблеми перекладів Figaro |

## QA-сканери

Для перевірки злиплих токенів в італійських даних є read-only скрипт:

```bash
python3 authoring/tools/scan_joined_words.py
```

Для італійських перекладів є повний read-only аудит Figaro: всі act-файли
і весь кеш перевіряються на артиклі як займенники, хибні дієслівні форми,
русизми в рядках, глоси, що лишилися італійськими, і хибні сусідні мови
(`foco` → «вогонь», `core` → «серце», `sposo` → «наречений»,
`siviglia` → «Севілья», `nastro` → «стрічка» тощо):

```bash
python3 authoring/tools/scan_translation_issues.py
python3 authoring/tools/fix_translation_issues.py  # застосовує ті самі куровані виправлення
```

Повний курований словник і рядки лежать у
`authoring/tools/libretto_enrich/figaro_lexicon.py` (`FROM_SURFACE`, `FROM_LINE`).
Обидва інструменти використовують його, тож перевірка й виправлення не
розходяться. Італійські службові слова мають власний курований словник
(`CURATED_IT` у `authoring/tools/libretto_enrich/pipeline.py`) і куровані рядки
у `CURATED_LINES`, тож `il` не успадковує французьке значення «він»,
а `or` — не «золото».
