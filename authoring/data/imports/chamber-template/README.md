# Шаблон камерного вокалу

`spec.json` описує один камерний твір: романс, арію або вокальний цикл.

- `work` — метадані для `data/catalog.json`. `kind` завжди `chamber`, `chamberType` — `cycle`, `romance` або `aria`.
- `act` — один акт. Для циклу це контейнер номерів, для романсу/арії — єдиний номер.
- `numbers` — упорядкований список номерів. Кожен номер стає сценою в `data/chamber/<work-id>/act1.json`.
- `lines[].text` — оригінальний текст без змін. `lines[].meaning` — український переклад рядка.
- `number`, `numberUk` можна не вказувати: імпортер пронумерує номери як `№ 1`, `№ 2`…
- `key`, `keyUk`, `tempoNote`, `duration` — необов'язкові метадані.

Імпорт:

```bash
python3 authoring/tools/import_chamber.py --spec authoring/data/imports/chamber-template/spec.json --dry-run
python3 authoring/tools/import_chamber.py --spec authoring/data/imports/chamber-template/spec.json
```

Після імпорту дані можна збагатити наявним пайплайном:

```bash
python3 authoring/tools/enrich_ipa.py --opera <work-id> --dry-run
python3 authoring/tools/enrich_ipa.py --opera <work-id>
```

Приховування номерів і добірка — це стан інтерфейсу (`localStorage`), а не дані.
Файли в `data/chamber/` ніколи не змінюються через дії в каталозі.
