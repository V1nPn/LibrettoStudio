/**
 * Парсер Markdown-модулів Libretto Studio (формат v1).
 *
 * Модуль описує чистий розбір: він не звертається до DOM, мережі чи
 * IndexedDB, тому його можна перевіряти окремо й використовувати в
 * авторських інструментах.
 */

const KNOWN_FRONTMATTER = new Set([
  'format', 'formatVersion', 'id', 'version', 'kind', 'chamberType', 'visibility'
]);

const CHAMBER_TYPES = new Set(['romance', 'cycle', 'scenic-cantata']);
const ROLE_COLUMNS = ['партія', 'голос', 'оригінал'];
const GLOSSARY_COLUMNS = {
  'слово': 'word',
  'вимова': 'ipa',
  'ipa': 'ipa',
  'транскрипція': 'ipa',
  'переклад': 'literal',
  'лема': 'base',
  'частина мови': 'pos',
  'примітка': 'note',
  'факт': 'fact',
  'контекст': 'context'
};

const LANGUAGE_CODES = {
  'українська': 'uk-UA',
  'італійська': 'it-IT',
  'французька': 'fr-FR',
  'німецька': 'de-DE',
  'англійська': 'en-US',
  'іспанська': 'es-ES',
  'польська': 'pl-PL',
  'чеська': 'cs-CZ',
  'латинська': 'la',
  'російська': 'ru-RU'
};

const UK_TRANSLIT = {
  а: 'a', б: 'b', в: 'v', г: 'h', ґ: 'g', д: 'd', е: 'e', є: 'ye', ж: 'zh',
  з: 'z', и: 'y', і: 'i', ї: 'yi', й: 'y', к: 'k', л: 'l', м: 'm', н: 'n',
  о: 'o', п: 'p', р: 'r', с: 's', т: 't', у: 'u', ф: 'f', х: 'kh', ц: 'ts',
  ч: 'ch', ш: 'sh', щ: 'shch', ь: '', ю: 'yu', я: 'ya', ы: 'y', э: 'e',
  ъ: '', ё: 'yo'
};

function stripInlineMarkdown(value) {
  return String(value || '')
    .replace(/\*\*/g, '')
    .replace(/__/g, '')
    .replace(/`/g, '')
    .replace(/^\s*\*(.*?)\*\s*$/s, '$1')
    .trim();
}

export function slugifyRoleId(value) {
  const source = String(value || '').trim().toLowerCase();
  let out = '';
  for (const ch of source) {
    if (UK_TRANSLIT[ch] !== undefined) out += UK_TRANSLIT[ch];
    else if (/[a-z0-9]/.test(ch)) out += ch;
    else out += '-';
  }
  return out.replace(/-+/g, '-').replace(/^-|-$/g, '') || 'role';
}

function parseFrontMatter(source) {
  const match = source.match(/^---[ \t]*\n([\s\S]*?)\n---[ \t]*(?:\n|$)/);
  if (!match) return { error: 'Файл має починатися з YAML front matter між двома лініями ---.' };
  const data = {};
  const errors = [];
  const lines = match[1].split('\n');
  for (let i = 0; i < lines.length; i += 1) {
    const raw = lines[i];
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const pair = line.match(/^([A-Za-z][A-Za-z0-9_-]*)\s*:\s*(.*)$/);
    if (!pair) {
      errors.push(`Front matter, рядок ${i + 1}: очікується «ключ: значення».`);
      continue;
    }
    let value = pair[2].trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1)
        .replace(/\\"/g, '"')
        .replace(/''/g, "'");
    }
    if (value === '') value = '';
    data[pair[1]] = value;
  }
  return { data, rest: source.slice(match[0].length), errors };
}

function parseNameWithOriginal(value) {
  const raw = String(value || '').trim();
  const match = raw.match(/^(.*?)\s*\(\*([^)]+?)\*\)\s*$/s);
  if (match) {
    return { name: match[1].trim(), original: match[2].trim() };
  }
  return { name: stripInlineMarkdown(raw), original: '' };
}

function parseNameList(value) {
  const text = String(value || '').trim();
  if (!text || text === '—' || text === '-') return { name: '', original: '' };
  const parts = text.split(/\s+·\s+/);
  const name = stripInlineMarkdown(parts.shift() || '');
  return {
    name,
    original: stripInlineMarkdown(parts.join(' · '))
  };
}

function parseLanguage(value) {
  const raw = String(value || '').trim();
  const codeMatch = raw.match(/`([^`]+)`/);
  let code = codeMatch ? codeMatch[1].trim() : '';
  let rest = codeMatch ? raw.replace(codeMatch[0], '').trim() : raw;
  rest = rest.replace(/\s*[·•]\s*$/, '').replace(/\s*[·•]\s+$/, '').trim();
  // Прибираємо роздільник, якщо код стояв у кінці: «Назва (*Оригінал*) · `it-IT`».
  rest = rest.replace(/\s*[·•]\s*$/g, '').trim();
  const parsed = parseNameWithOriginal(rest);
  return { name: parsed.name || stripInlineMarkdown(rest), original: parsed.original, code };
}

function parseOptionalDate(value) {
  const parsed = parseNameWithOriginal(value);
  return { text: parsed.name, original: parsed.original || parsed.name };
}

function parseTableCells(line) {
  const source = String(line || '').trim();
  if (!source.startsWith('|')) return null;
  const body = source.endsWith('|') ? source.slice(1, -1) : source.slice(1);
  const cells = [];
  let current = '';
  let escaped = false;
  for (const ch of body) {
    if (escaped) {
      current += ch;
      escaped = false;
    } else if (ch === '\\') {
      escaped = true;
    } else if (ch === '|') {
      cells.push(current.trim());
      current = '';
    } else {
      current += ch;
    }
  }
  cells.push(current.trim());
  return cells;
}

function isTableSeparator(line) {
  const cells = parseTableCells(line);
  return !!cells && cells.length > 0 && cells.every(cell => /^:?-{3,}:?$/.test(cell.trim()));
}

function isTableRow(line) {
  const cells = parseTableCells(line);
  return !!cells && cells.length > 0;
}

function readTable(lines, startIndex) {
  let i = startIndex;
  while (i < lines.length && !lines[i].trim()) i += 1;
  if (i >= lines.length || !isTableRow(lines[i])) return null;
  const headers = parseTableCells(lines[i]).map(cell => stripInlineMarkdown(cell));
  i += 1;
  if (i < lines.length && isTableSeparator(lines[i])) i += 1;
  const rows = [];
  while (i < lines.length && isTableRow(lines[i])) {
    if (!isTableSeparator(lines[i])) rows.push(parseTableCells(lines[i]));
    i += 1;
  }
  return { headers, rows, endIndex: i };
}

function normalizeHeader(value) {
  return stripInlineMarkdown(value).toLowerCase().replace(/\s+/g, ' ').trim();
}

function parseRoleTable(table, errors) {
  const index = new Map();
  table.headers.forEach((header, idx) => {
    index.set(normalizeHeader(header), idx);
  });
  const partyCol = index.has('партія') ? index.get('партія') : index.get('персонаж');
  if (partyCol === undefined) {
    errors.push('Таблиця «Дійові особи» повинна мати колонку «Партія».');
    return [];
  }
  const voiceCol = index.has('голос') ? index.get('голос') : undefined;
  const originalCol = index.has('оригінал') ? index.get('оригінал') : undefined;
  const roles = [];
  const usedIds = new Set();
  const seenNames = new Set();
  table.rows.forEach((cells, rowIndex) => {
    const party = stripInlineMarkdown(cells[partyCol] || '');
    if (!party) return;
    if (seenNames.has(party)) {
      errors.push(`Таблиця «Дійові особи», рядок ${rowIndex + 1}: партія «${party}» повторюється.`);
      return;
    }
    seenNames.add(party);
    const voice = voiceCol !== undefined ? stripInlineMarkdown(cells[voiceCol] || '') : '';
    const original = parseNameList(originalCol !== undefined ? cells[originalCol] : '');
    let id = slugifyRoleId(party);
    let suffix = 2;
    while (usedIds.has(id)) {
      id = `${slugifyRoleId(party)}-${suffix}`;
      suffix += 1;
    }
    usedIds.add(id);
    roles.push({
      id,
      nameUk: party,
      name: original.name || party,
      voice: voice && voice !== '—' ? voice : '',
      voiceOriginal: original.original || (voice && voice !== '—' ? voice : '')
    });
  });
  if (!roles.length) errors.push('Таблиця «Дійові особи» не містить жодної партії.');
  return roles;
}

function parseGlossaryTable(table, errors) {
  const index = new Map();
  table.headers.forEach((header, idx) => {
    const key = GLOSSARY_COLUMNS[normalizeHeader(header)];
    if (key && !index.has(key)) index.set(key, idx);
  });
  if (!index.has('word') || !index.has('literal')) {
    errors.push('Таблиця «Словничок» повинна мати колонки «Слово» і «Переклад».');
    return [];
  }
  const entries = [];
  table.rows.forEach(cells => {
    const word = stripInlineMarkdown(cells[index.get('word')] || '');
    if (!word) return;
    entries.push({
      word,
      ipa: index.has('ipa') ? stripInlineMarkdown(cells[index.get('ipa')] || '') : '',
      literal: index.has('literal') ? stripInlineMarkdown(cells[index.get('literal')] || '') : '',
      base: index.has('base') ? stripInlineMarkdown(cells[index.get('base')] || '') : '',
      pos: index.has('pos') ? stripInlineMarkdown(cells[index.get('pos')] || '') : '',
      note: index.has('note') ? stripInlineMarkdown(cells[index.get('note')] || '') : '',
      fact: index.has('fact') ? stripInlineMarkdown(cells[index.get('fact')] || '') : '',
      context: index.has('context') ? stripInlineMarkdown(cells[index.get('context')] || '') : ''
    });
  });
  return entries;
}

function consumeOriginalLine(lines, index) {
  let i = index;
  while (i < lines.length && !lines[i].trim()) i += 1;
  if (i >= lines.length) return { text: '', nextIndex: index };
  const trimmed = lines[i].trim();
  const match = trimmed.match(/^\*(?!\*|\(|\[)(.+?)\*\s*$/);
  if (!match) return { text: '', nextIndex: index };
  return { text: match[1].trim(), nextIndex: i + 1 };
}

function parseDirection(value) {
  const raw = String(value || '').trim();
  if (!raw) return { display: '', original: '' };
  const parts = raw.split(/\s+[—–]\s+|\s+-\s+/);
  if (parts.length >= 2) {
    const first = parts[0].trim();
    // Тире розділяє оригінал і переклад лише тоді, коли перша частина
    // справді схожа на іншомовний оригінал (латиниця без кирилиці).
    // Українська ремарка може містити тире як звичайний розділовий знак.
    const hasCyrillic = /[А-Яа-яІіЇїЄєҐґ]/.test(first);
    const hasLatin = /[A-Za-zÀ-ÖØ-öø-ÿ]/.test(first);
    if (hasLatin && !hasCyrillic) {
      return { display: parts.slice(1).join(' — ').trim(), original: first };
    }
  }
  return { display: raw, original: '' };
}


function looksLikeNumberLabel(text) {
  const value = String(text || '').trim();
  return /^(?:Сцена|Картина|Частина|Номер|Дія|Акт|Scena|Scene|Scène|Atto|Acte|Act|Teil|Nummer)(?:\.|\s|$)/i.test(value)
    || /^(?:№|N°|Nº|N\.|No\.?)\s*[0-9IVXLC]+/i.test(value);
}

function splitTitleParts(text) {
  return String(text || '').split(/\s+·\s+/).map(part => part.trim()).filter(Boolean);
}

function parseSceneHeading(text) {
  const parts = splitTitleParts(text);
  if (!parts.length) return { numberUk: '', titleUk: '' };
  if (looksLikeNumberLabel(parts[0])) {
    return { numberUk: parts[0], titleUk: parts.slice(1).join(' · ') };
  }
  return { numberUk: '', titleUk: parts.join(' · ') };
}

function parseOriginalSceneLabel(text) {
  const parts = splitTitleParts(text);
  if (!parts.length) return { number: '', title: '' };
  if (looksLikeNumberLabel(parts[0])) {
    return { number: parts[0], title: parts.slice(1).join(' · ') };
  }
  return { number: '', title: parts.join(' · ') };
}

function makeUniqueIdFactory(seen) {
  return base => {
    let id = base;
    let suffix = 2;
    while (seen.has(id)) {
      id = `${base}-${suffix}`;
      suffix += 1;
    }
    seen.add(id);
    return id;
  };
}

function normalizeTokenKey(token) {
  return String(token || '')
    .replace(/[’‘ʼ`´]/g, "'")
    .replace(/^[\s.,!?;:…"'«»„“”‘’()\[\]{}—–-]+|[\s.,!?;:…"'«»„“”‘’()\[\]{}—–-]+$/g, '')
    .toLowerCase();
}

function normalizeContext(value) {
  return String(value || '')
    .replace(/[’‘ʼ`´]/g, "'")
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

function tokenizeLine(text) {
  return String(text || '').trim().split(/\s+/).filter(Boolean);
}

function buildWordsForLines(acts, glossary) {
  const byWord = new Map();
  glossary.forEach(entry => {
    const key = normalizeTokenKey(entry.word);
    if (!key) return;
    if (!byWord.has(key)) byWord.set(key, []);
    byWord.get(key).push(entry);
  });

  acts.forEach(act => {
    act.scenes.forEach(scene => {
      scene.lines.forEach(line => {
        if (line.isStageDirection || line.isTempo) {
          line.words = [];
          return;
        }
        const tokens = tokenizeLine(line.sourceText);
        const lineContext = normalizeContext(line.sourceText);
        line.words = tokens.map(token => {
          const candidates = byWord.get(normalizeTokenKey(token)) || [];
          let found = null;
          if (candidates.length) {
            found = candidates.find(entry => entry.context && lineContext.includes(normalizeContext(entry.context)))
              || candidates.find(entry => !entry.context)
              || candidates[0];
          }
          return {
            text: token,
            ipa: found ? found.ipa : '',
            literal: found ? found.literal : '',
            base: found ? found.base : '',
            pos: found ? found.pos : '',
            note: found ? found.note : '',
            fact: found ? found.fact : ''
          };
        });
      });
    });
  });
}

function buildReaderShape(module, options = {}) {
  const workId = module.id;
  const seenScenes = new Set();
  const makeSceneId = makeUniqueIdFactory(seenScenes);

  const work = {
    id: workId,
    titleUk: module.meta.titleUk,
    titleOriginal: module.meta.titleOriginal || module.meta.titleUk,
    catalogNumber: module.meta.catalogNumber || '',
    composer: module.meta.composer,
    composerOriginal: module.meta.composerOriginal || module.meta.composer,
    language: module.meta.language,
    languageOriginal: module.meta.languageOriginal || module.meta.language,
    speechLang: module.meta.speechLang,
    audioLang: module.meta.audioLang,
    librettist: module.meta.librettist || '',
    librettistOriginal: module.meta.librettistOriginal || module.meta.librettist || '',
    translator: module.meta.translator || '',
    translatorOriginal: module.meta.translatorOriginal || module.meta.translator || '',
    premiere: module.meta.premiere || '',
    premiereOriginal: module.meta.premiereOriginal || module.meta.premiere || '',
    source: module.meta.source || '',
    license: module.meta.license || '',
    visibility: module.visibility,
    version: module.version,
    local: true,
    roles: module.roles.map(role => ({ ...role })),
    acts: [],
    arias: []
  };
  if (module.kind === 'chamber') {
    work.kind = 'chamber';
    work.chamberType = module.chamberType;
  }

  const actsData = [];
  let pieceCounterGlobal = 0;
  module.acts.forEach((rawAct, actIndexZero) => {
    const actIndex = actIndexZero + 1;
    const actTitle = rawAct.actTitle || (module.kind === 'chamber' ? `Частина ${actIndex}` : `Дія ${actIndex}`);
    const actTitleOriginal = rawAct.actTitleOriginal || actTitle;
    const file = `local:${workId}:${actIndex}`;
    const actScenesFull = [];
    const actScenesMeta = [];

    (rawAct.scenes || []).forEach(rawScene => {
      const sceneId = makeSceneId(`${workId}-a${actIndex}-s${(rawAct.scenes || []).indexOf(rawScene) + 1}`);
      const scene = {
        id: sceneId,
        number: rawScene.number || '',
        numberUk: rawScene.numberUk || rawScene.number || '',
        title: rawScene.title || rawScene.titleUk || '',
        titleUk: rawScene.titleUk || rawScene.title || '',
        tempoNote: rawScene.tempoNote || '',
        setting: rawScene.settingOriginal || rawScene.settingUk || '',
        settingUk: rawScene.settingUk || rawScene.settingOriginal || '',
        settingOriginal: rawScene.settingOriginal || rawScene.settingUk || '',
        lines: []
      };

      const pieceIdByLocalIndex = new Map();
      const scenePieces = [];
      let pieceMetaSeq = 0;
      let previousPieceKey = null;
      rawScene.lines.forEach((rawLine, lineIndex) => {
        const lineNum = lineIndex + 1;
        const line = {
          ...rawLine,
          id: `${workId}-a${actIndex}-s${(rawAct.scenes || []).indexOf(rawScene) + 1}-l${lineNum}`,
          num: lineNum,
          roles: Array.isArray(rawLine.roles) ? [...rawLine.roles] : [],
          speakerLabel: rawLine.speakerLabel || '',
          sourceText: rawLine.sourceText || '',
          meaning: rawLine.meaning || '',
          isTempo: !!rawLine.isTempo,
          tempo: rawLine.tempo || '',
          stageDirection: rawLine.stageDirection || '',
          stageDirectionUk: rawLine.stageDirectionUk || '',
          stageDirectionOriginal: rawLine.stageDirectionOriginal || '',
          words: rawLine.words || [],
          lang: rawLine.lang || module.meta.speechLang.split('-')[0]
        };

        const localPieceKey = rawLine._pieceIndex ? String(rawLine._pieceIndex) : '';
        if (localPieceKey) {
          if (!pieceIdByLocalIndex.has(localPieceKey)) {
            pieceCounterGlobal += 1;
            pieceIdByLocalIndex.set(localPieceKey, `${sceneId}-p${pieceCounterGlobal}`);
            // Номери сцени (####) лишаються в тексті модуля; для списку сцен
            // збираємо їхні підписи й назви з рядків, не змінюючи формат модуля.
            if (rawLine.piece || rawLine.form || rawLine.formOriginal) {
              scenePieces.push({
                atLine: lineIndex,
                rank: 1,
                seq: pieceMetaSeq += 1,
                label: rawLine.piece || '',
                form: rawLine.form || '',
                formOriginal: rawLine.formOriginal || rawLine.form || ''
              });
            }
          }
          line.pieceId = pieceIdByLocalIndex.get(localPieceKey);
          line.piece = rawLine.piece || '';
          line.form = rawLine.form || '';
          line.formOriginal = rawLine.formOriginal || rawLine.form || '';
          line.pieceTitle = rawLine.pieceTitle || line.formOriginal || line.form || '';
          line.pieceTitleUk = rawLine.pieceTitleUk || rawLine.form || '';
          line.section = rawLine.section || '';
          line.sectionOriginal = rawLine.sectionOriginal || line.section;
          line.isSectionStart = rawLine._pieceIndex !== previousPieceKey;
          previousPieceKey = rawLine._pieceIndex;
        } else {
          line.piece = '';
          line.pieceId = '';
          line.form = '';
          line.formOriginal = '';
          line.pieceTitle = '';
          line.pieceTitleUk = '';
          line.section = '';
          line.sectionOriginal = '';
          line.isSectionStart = false;
          previousPieceKey = null;
        }
        delete line._pieceIndex;
        scene.lines.push(line);
      });

      const emptyPiecesForScene = [];
      (rawScene.emptyPieces || []).forEach((pieceMeta, index) => {
        pieceCounterGlobal += 1;
        const key = `${sceneId}-p${pieceCounterGlobal}`;
        const form = pieceMeta.form || '';
        const formOriginal = pieceMeta.formOriginal || form;
        const label = pieceMeta.piece || '';
        emptyPiecesForScene.push({
          key,
          atLine: Number.isFinite(pieceMeta.atLine) ? pieceMeta.atLine : 0,
          piece: label,
          form,
          formOriginal,
          pieceTitle: pieceMeta.pieceTitle || formOriginal || form,
          pieceTitleUk: pieceMeta.pieceTitleUk || form,
          section: pieceMeta.section || '',
          sectionOriginal: pieceMeta.sectionOriginal || pieceMeta.section || ''
        });
        if (label || form || formOriginal) {
          scenePieces.push({
            atLine: Number.isFinite(pieceMeta.atLine) ? pieceMeta.atLine : 0,
            rank: 0,
            seq: index,
            label,
            form,
            formOriginal
          });
        }
      });
      if (emptyPiecesForScene.length) scene.emptyPieces = emptyPiecesForScene;
      const orderedScenePieces = scenePieces
        .slice()
        .sort((a, b) => (a.atLine - b.atLine) || (a.rank - b.rank) || (a.seq - b.seq))
        .map(({ label, form, formOriginal }) => ({ label, form, formOriginal }));

      const sceneMeta = {
        id: sceneId,
        number: scene.number,
        numberUk: scene.numberUk,
        title: scene.title,
        titleUk: scene.titleUk,
        tempoNote: scene.tempoNote,
        setting: scene.setting,
        settingUk: scene.settingUk,
        settingOriginal: scene.settingOriginal
      };
      if (orderedScenePieces.length) sceneMeta.pieces = orderedScenePieces;
      if (module.kind === 'chamber') {
        sceneMeta.key = '';
        sceneMeta.keyUk = '';
        sceneMeta.duration = '';
        sceneMeta.isInstrumental = false;
        sceneMeta.defaultHidden = false;
        sceneMeta.roles = Array.from(new Set(scene.lines.flatMap(line => line.roles || [])));
        sceneMeta.lineCount = scene.lines.length;
      }

      actScenesFull.push(scene);
      actScenesMeta.push(sceneMeta);
    });

    const actMeta = {
      actIndex,
      actTitle,
      actTitleOriginal,
      file,
      local: true,
      scenes: actScenesMeta
    };
    work.acts.push(actMeta);

    const actData = {
      operaId: workId,
      workId,
      actIndex,
      actTitle,
      actTitleOriginal,
      scenes: actScenesFull
    };
    actsData.push({ file, actData, actMeta });
  });

  module.acts.forEach((act, idx) => {
    // Дані для diff зберігаються в самому module; work лише посилається на них.
    if (!act.actTitle) act.actTitle = work.acts[idx].actTitle;
  });

  return { work, actsData };
}

export function parseModuleMarkdown(sourceInput) {
  let source = String(sourceInput || '').replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
  const errors = [];
  const warnings = [];

  if (/<\/?[A-Za-z][A-Za-z0-9-]*(?:\s[^>\n]*)?\/?>/i.test(source)
    || /\bjavascript\s*:/i.test(source)) {
    errors.push('У файлі знайдено сирий HTML/скрипт. Модуль — це декларативні дані, тому HTML і JavaScript заборонені.');
  }

  const front = parseFrontMatter(source);
  if (front.error) {
    return { ok: false, errors: [front.error], warnings, module: null, work: null, actsData: [] };
  }
  errors.push(...front.errors);
  const fm = front.data || {};

  Object.keys(fm).forEach(key => {
    if (!KNOWN_FRONTMATTER.has(key)) warnings.push(`Невідоме поле front matter «${key}» проігноровано.`);
  });

  if (fm.format !== 'libretto-module') {
    errors.push('Поле format у front matter повинно дорівнювати libretto-module.');
  }
  const formatVersion = Number(fm.formatVersion);
  if (formatVersion !== 1) {
    errors.push(`Версія формату «${fm.formatVersion || '—'}» не підтримується. Ця читалка підтримує formatVersion: 1.`);
  }
  const id = String(fm.id || '').trim();
  if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(id)) {
    errors.push('Поле id у front matter має містити лише малі латинські літери, цифри та дефіси (наприклад: mozart-figaro).');
  }
  const version = Number(fm.version);
  if (!Number.isInteger(version) || version < 1) {
    errors.push('Поле version у front matter має бути цілим числом ≥ 1.');
  }
  const kind = String(fm.kind || '').trim();
  if (!['opera', 'chamber'].includes(kind)) {
    errors.push('Поле kind у front matter має бути opera або chamber.');
  }
  let chamberType = String(fm.chamberType || '').trim();
  if (kind === 'chamber' && !CHAMBER_TYPES.has(chamberType)) {
    errors.push('Для kind: chamber поле chamberType має бути romance, cycle або scenic-cantata.');
  }
  if (kind === 'opera' && chamberType) {
    warnings.push('Поле chamberType для опери ігнорується.');
    chamberType = '';
  }
  const visibility = String(fm.visibility || '').trim();
  if (!['public', 'local'].includes(visibility)) {
    errors.push('Поле visibility у front matter має бути public або local.');
  }

  const lines = front.rest.split('\n');
  let firstH2 = -1;
  for (let i = 0; i < lines.length; i += 1) {
    if (/^##\s+/.test(lines[i].trim()) && !/^###/.test(lines[i].trim())) {
      firstH2 = i;
      break;
    }
  }
  const headerEnd = firstH2 >= 0 ? firstH2 : lines.length;
  const headerLines = lines.slice(0, headerEnd);

  const meta = {
    titleUk: '',
    titleOriginal: '',
    composer: '',
    composerOriginal: '',
    librettist: '',
    librettistOriginal: '',
    translator: '',
    translatorOriginal: '',
    language: '',
    languageOriginal: '',
    speechLang: '',
    audioLang: '',
    catalogNumber: '',
    premiere: '',
    premiereOriginal: '',
    source: '',
    license: ''
  };

  let h1Count = 0;
  let titleOriginalConsumed = false;
  let metadataStarted = false;
  headerLines.forEach(rawLine => {
    const trimmed = rawLine.trim();
    if (!trimmed) return;
    const h1 = trimmed.match(/^#\s+(.+?)\s*$/);
    if (h1) {
      h1Count += 1;
      if (h1Count === 1) meta.titleUk = h1[1].trim();
      return;
    }
    if (h1Count === 1 && !metadataStarted && !titleOriginalConsumed) {
      const titleMatch = trimmed.match(/^\*(?!\*|\(|\[)(.+?)\*\s*$/);
      if (titleMatch) {
        meta.titleOriginal = titleMatch[1].trim();
        titleOriginalConsumed = true;
        return;
      }
    }
    const metaMatch = trimmed.match(/^-\s+\*\*(.+?)\*\*\s*:?\s*(.*)$/);
    if (metaMatch) {
      metadataStarted = true;
      const field = metaMatch[1].replace(/:\s*$/, '').trim().toLowerCase();
      const value = metaMatch[2].trim();
      if (field === 'композитор') {
        const parsed = parseNameWithOriginal(value);
        meta.composer = parsed.name;
        meta.composerOriginal = parsed.original || parsed.name;
      } else if (field === 'лібрето') {
        const parsed = parseNameWithOriginal(value);
        meta.librettist = parsed.name;
        meta.librettistOriginal = parsed.original || parsed.name;
      } else if (field === 'переклад' || field === 'український переклад' || field === 'перекладач') {
        const parsed = parseNameWithOriginal(value);
        meta.translator = parsed.name;
        meta.translatorOriginal = parsed.original || parsed.name;
      } else if (field === 'мова') {
        const parsed = parseLanguage(value);
        meta.language = parsed.name;
        meta.languageOriginal = parsed.original || parsed.name;
        if (parsed.code) {
          meta.speechLang = parsed.code;
        } else {
          const fallback = LANGUAGE_CODES[parsed.name.toLowerCase()] || '';
          if (fallback) {
            meta.speechLang = fallback;
            warnings.push(`У полі «Мова» не вказано код мови в бектиках; використано ${fallback}.`);
          } else {
            meta.speechLang = 'uk-UA';
            warnings.push('У полі «Мова» не вказано код мови в бектиках; використано uk-UA.');
          }
        }
      } else if (field === 'каталожний номер') {
        meta.catalogNumber = stripInlineMarkdown(value);
      } else if (field === 'прем\'єра' || field === 'прем’єра' || field === 'премʼєра') {
        const parsed = parseOptionalDate(value);
        meta.premiere = parsed.text;
        meta.premiereOriginal = parsed.original;
      } else if (field === 'джерело') {
        meta.source = stripInlineMarkdown(value);
      } else if (field === 'ліцензія') {
        meta.license = stripInlineMarkdown(value);
      }
      return;
    }
  });

  if (h1Count === 0) errors.push('У модулі немає заголовка # з назвою.');
  if (h1Count > 1) warnings.push('У модулі більше одного заголовка рівня #; використано перший.');
  if (!meta.composer) errors.push('Не вказано обов’язкове поле «Композитор».');
  if (!meta.language) errors.push('Не вказано обов’язкове поле «Мова».');
  if (visibility === 'public') {
    if (!meta.source) warnings.push('Публічний модуль без поля «Джерело».');
    if (!meta.license) warnings.push('Публічний модуль без поля «Ліцензія».');
  }
  if (meta.speechLang) meta.audioLang = meta.speechLang.split('-')[0].toLowerCase();

  let roles = [];
  let glossary = [];
  const acts = [];
  let currentAct = null;
  let currentScene = null;
  let currentPiece = null;
  let currentSpeaker = null;
  let lastLine = null;

  const roleByName = new Map();
  const ensureAct = () => {
    if (currentAct) return currentAct;
    currentAct = {
      actTitle: '',
      actTitleOriginal: '',
      scenes: [],
      _heading: ''
    };
    acts.push(currentAct);
    return currentAct;
  };

  const makeScene = (heading) => {
    const parsed = parseSceneHeading(heading);
    return {
      numberUk: parsed.numberUk,
      number: '',
      titleUk: parsed.titleUk,
      title: '',
      settingUk: '',
      settingOriginal: '',
      tempoNote: '',
      lines: [],
      _pieceCounter: 0,
      _pieceHeadings: [],
      _heading: heading
    };
  };

  const ensureScene = () => {
    if (currentScene) return currentScene;
    const act = ensureAct();
    if (!act._implicitScene) {
      const heading = kind === 'chamber' ? (act._heading || '') : '';
      const scene = makeScene(heading);
      if (kind === 'chamber' && act._heading) {
        // H2 у камерному модулі може бути одразу номером.
        scene._fromActHeading = true;
      }
      act._implicitScene = scene;
      act.scenes.push(scene);
    }
    currentScene = act._implicitScene;
    return currentScene;
  };

  const applyPieceHeading = (heading, index, originalText) => {
    const parts = splitTitleParts(heading);
    let pieceLabel = '';
    let formUk = heading;
    if (parts.length && looksLikeNumberLabel(parts[0])) {
      pieceLabel = parts[0];
      formUk = parts.slice(1).join(' · ');
    }
    let formOriginal = originalText || formUk;
    if (originalText) {
      const origParts = splitTitleParts(originalText);
      if (looksLikeNumberLabel(origParts[0])) {
        formOriginal = origParts.slice(1).join(' · ') || origParts[0];
      }
    }
    const section = [pieceLabel, formUk].filter(Boolean).join(' · ');
    const sectionOriginal = [pieceLabel, formOriginal].filter(Boolean).join(' · ');
    return {
      index,
      piece: pieceLabel,
      form: formUk,
      formOriginal,
      pieceTitle: formOriginal || formUk,
      section,
      sectionOriginal
    };
  };

  const parseSpeakerLine = (trimmed) => {
    const match = trimmed.match(/^\*\*(.+?)\*\*(?:\s*\*\((.*)\)\*)?\s*$/);
    if (!match) return null;
    const names = match[1].split(/\s+\+\s+/).map(name => name.trim()).filter(Boolean);
    const roleIds = [];
    let missing = '';
    names.forEach(name => {
      const role = roleByName.get(name);
      if (role) roleIds.push(role.id);
      else if (!missing) missing = name;
    });
    if (missing) {
      errors.push(`Репліка посилається на персонажа «${missing}», якого немає в таблиці ролей.`);
    }
    const inlineDirection = match[2] ? parseDirection(match[2]) : null;
    return {
      roles: roleIds,
      speakerLabel: names.join(' + '),
      direction: inlineDirection
    };
  };

  for (let i = firstH2 >= 0 ? firstH2 : lines.length; i < lines.length; i += 1) {
    const rawLine = lines[i];
    const trimmed = rawLine.trim();
    if (!trimmed) continue;

    // Заголовки рівня ##.
    if (/^##\s+/.test(trimmed) && !/^###/.test(trimmed)) {
      const heading = trimmed.replace(/^##\s+/, '').trim();
      const normalized = heading.toLowerCase();
      currentSpeaker = null;
      lastLine = null;
      if (normalized === 'дійові особи') {
        currentAct = null;
        currentScene = null;
        currentPiece = null;
        const table = readTable(lines, i + 1);
        if (!table) {
          errors.push('Після заголовка «Дійові особи» немає Markdown-таблиці.');
        } else {
          roles = parseRoleTable(table, errors);
          roles.forEach(role => {
            roleByName.set(role.nameUk, role);
            if (!roleByName.has(role.name)) roleByName.set(role.name, role);
          });
          i = table.endIndex - 1;
        }
        continue;
      }
      if (normalized === 'словничок') {
        currentAct = null;
        currentScene = null;
        currentPiece = null;
        const table = readTable(lines, i + 1);
        if (!table) {
          warnings.push('Заголовок «Словничок» є, але таблиці під ним немає.');
        } else {
          glossary = parseGlossaryTable(table, errors);
          i = table.endIndex - 1;
        }
        continue;
      }

      const orig = consumeOriginalLine(lines, i + 1);
      currentAct = {
        actTitle: heading,
        actTitleOriginal: orig.text || '',
        scenes: [],
        _heading: heading
      };
      acts.push(currentAct);
      currentScene = null;
      currentPiece = null;
      if (orig.text) i = orig.nextIndex - 1;
      continue;
    }

    // Заголовки рівня ###.
    if (/^###\s+/.test(trimmed) && !/^####/.test(trimmed)) {
      if (!currentAct) {
        errors.push(`Заголовок «${trimmed}» рівня ### стоїть до заголовка ##.`);
        currentAct = {
          actTitle: '',
          actTitleOriginal: '',
          scenes: [],
          _heading: ''
        };
        acts.push(currentAct);
      }
      if (currentAct._implicitScene && !currentAct._implicitScene.lines.length) {
        currentAct.scenes = currentAct.scenes.filter(scene => scene !== currentAct._implicitScene);
        currentAct._implicitScene = null;
      }
      const heading = trimmed.replace(/^###\s+/, '').trim();
      const orig = consumeOriginalLine(lines, i + 1);
      const scene = makeScene(heading);
      if (orig.text) {
        const parsedOrig = parseOriginalSceneLabel(orig.text);
        scene.number = parsedOrig.number || '';
        if (parsedOrig.number && parsedOrig.title && !scene.titleUk) scene.titleUk = parsedOrig.title;
        if (!parsedOrig.number && parsedOrig.title) scene.title = parsedOrig.title;
        else if (parsedOrig.number && parsedOrig.title) scene.title = parsedOrig.title;
      }
      currentScene = scene;
      currentPiece = null;
      currentScene._pieceCounter = 0;
      currentAct.scenes.push(scene);
      currentSpeaker = null;
      lastLine = null;
      if (orig.text) i = orig.nextIndex - 1;
      continue;
    }

    // Заголовки рівня #### — музичний номер/форма всередині сцени.
    if (/^####\s+/.test(trimmed)) {
      if (!currentScene) {
        errors.push(`Заголовок «${trimmed}» рівня #### стоїть до заголовка сцени ###.`);
      }
      const scene = ensureScene();
      const heading = trimmed.replace(/^####\s+/, '').trim();
      const orig = consumeOriginalLine(lines, i + 1);
      scene._pieceCounter = (scene._pieceCounter || 0) + 1;
      currentPiece = applyPieceHeading(heading, scene._pieceCounter, orig.text);
      // Запам'ятовуємо заголовок номера, навіть якщо під ним немає жодної
      // репліки: порожній номер має лишатися в режимі «За номером».
      scene._pieceHeadings = scene._pieceHeadings || [];
      scene._pieceHeadings.push({
        index: currentPiece.index,
        atLine: scene.lines.length,
        piece: currentPiece.piece,
        form: currentPiece.form,
        formOriginal: currentPiece.formOriginal,
        pieceTitle: currentPiece.pieceTitle,
        pieceTitleUk: currentPiece.form,
        section: currentPiece.section,
        sectionOriginal: currentPiece.sectionOriginal
      });
      currentSpeaker = null;
      lastLine = null;
      if (orig.text) i = orig.nextIndex - 1;
      continue;
    }

    // Місце дії.
    const placeMatch = trimmed.match(/^\*\*Місце:\*\*\s*(.*)$/);
    if (placeMatch) {
      const scene = ensureScene();
      const parsed = parseNameWithOriginal(placeMatch[1]);
      scene.settingUk = parsed.name;
      scene.settingOriginal = parsed.original || parsed.name;
      continue;
    }

    // Самостійна позначка темпу — окремий абзац у квадратних дужках курсивом: *[Allegro maestoso]*.
    const tempoDirection = trimmed.match(/^\*\[(.*)\]\*\s*$/);
    if (tempoDirection) {
      const text = tempoDirection[1].trim();
      if (!text) {
        errors.push(`Рядок ${i + 1}: порожня позначка темпу *[]*.`);
        continue;
      }
      const scene = ensureScene();
      scene.lines.push({
        sourceText: '',
        meaning: '',
        roles: [],
        speakerLabel: '',
        stageDirection: '',
        stageDirectionOriginal: '',
        stageDirectionUk: '',
        isStageDirection: false,
        isTempo: true,
        tempo: text,
        _pieceIndex: currentPiece ? currentPiece.index : 0,
        piece: currentPiece ? currentPiece.piece : '',
        form: currentPiece ? currentPiece.form : '',
        formOriginal: currentPiece ? currentPiece.formOriginal : '',
        pieceTitle: currentPiece ? currentPiece.pieceTitle : '',
        pieceTitleUk: currentPiece ? currentPiece.form : '',
        section: currentPiece ? currentPiece.section : '',
        sectionOriginal: currentPiece ? currentPiece.sectionOriginal : ''
      });
      lastLine = null;
      continue;
    }

    // Самостійна ремарка в дужках курсивом — окремий рядок сцени.
    const standaloneDirection = trimmed.match(/^\*\((.*)\)\*\s*$/);
    if (standaloneDirection) {
      const dir = parseDirection(standaloneDirection[1]);
      const scene = ensureScene();
      scene.lines.push({
        sourceText: '',
        meaning: '',
        roles: [],
        speakerLabel: '',
        stageDirection: dir.display || '',
        stageDirectionOriginal: dir.original || '',
        stageDirectionUk: '',
        isStageDirection: true,
        _pieceIndex: currentPiece ? currentPiece.index : 0,
        piece: currentPiece ? currentPiece.piece : '',
        form: currentPiece ? currentPiece.form : '',
        formOriginal: currentPiece ? currentPiece.formOriginal : '',
        pieceTitle: currentPiece ? currentPiece.pieceTitle : '',
        pieceTitleUk: currentPiece ? currentPiece.form : '',
        section: currentPiece ? currentPiece.section : '',
        sectionOriginal: currentPiece ? currentPiece.sectionOriginal : ''
      });
      lastLine = null;
      continue;
    }

    // Ім'я мовця (за потреби з ремаркою в дужках).
    const speaker = parseSpeakerLine(trimmed);
    if (speaker) {
      currentSpeaker = speaker;
      lastLine = null;
      continue;
    }

    // Переклад до попереднього рядка.
    if (/^>>/.test(trimmed)) {
      const text = trimmed.replace(/^>>\s?/, '');
      if (!lastLine) {
        errors.push(`Рядок «${trimmed.slice(0, 40)}»: переклад >> стоїть без попереднього рядка >.`);
      } else {
        lastLine.meaning = text;
      }
      continue;
    }

    // Основний рядок лібрето.
    if (/^>/.test(trimmed)) {
      if (!currentSpeaker) {
        errors.push(`Рядок «${trimmed.slice(0, 40)}»: текст > стоїть без імені персонажа.`);
      }
      const scene = ensureScene();
      const text = trimmed.replace(/^>\s?/, '');
      const inlineDirection = currentSpeaker ? currentSpeaker.direction : null;
      const dir = inlineDirection;
      if (currentSpeaker) currentSpeaker.direction = null;
      const line = {
        sourceText: text,
        meaning: '',
        roles: currentSpeaker ? [...currentSpeaker.roles] : [],
        speakerLabel: currentSpeaker ? currentSpeaker.speakerLabel : '',
        stageDirection: dir ? dir.display : '',
        stageDirectionOriginal: dir ? dir.original : '',
        stageDirectionUk: '',
        _pieceIndex: currentPiece ? currentPiece.index : 0,
        piece: currentPiece ? currentPiece.piece : '',
        form: currentPiece ? currentPiece.form : '',
        formOriginal: currentPiece ? currentPiece.formOriginal : '',
        pieceTitle: currentPiece ? currentPiece.pieceTitle : '',
        pieceTitleUk: currentPiece ? currentPiece.form : '',
        section: currentPiece ? currentPiece.section : '',
        sectionOriginal: currentPiece ? currentPiece.sectionOriginal : ''
      };
      scene.lines.push(line);
      lastLine = line;
      continue;
    }

    // Порожній рядок або щось невідоме.
    if (trimmed.startsWith('|')) continue; // залишки таблиць поза відомими розділами
    warnings.push(`Рядок ${i + 1} поза структурою проігноровано: «${trimmed.slice(0, 60)}».`);
  }


  if (!acts.length) {
    errors.push('У модулі немає жодної дії або номера (заголовків ##).');
  }
  if (!roles.length) {
    if (!errors.some(error => error.includes('Дійові особи'))) {
      errors.push('У модулі немає таблиці «Дійові особи».');
    }
  }
  if (kind === 'chamber') {
    // Для камерного модуля H2 без вкладених ### трактується як номер.
    const normalizedActs = [];
    acts.forEach(act => {
      if (act._implicitScene) {
        const scene = act._implicitScene;
        if (act.actTitleOriginal) {
          const originalLabel = parseOriginalSceneLabel(act.actTitleOriginal);
          if (originalLabel.number && !scene.number) scene.number = originalLabel.number;
          if (originalLabel.title && !scene.title) scene.title = originalLabel.title;
        }
        normalizedActs.push({
          actTitle: scene.numberUk || scene.titleUk || act.actTitle || 'Номер',
          actTitleOriginal: act.actTitleOriginal || act.actTitle || '',
          scenes: [scene]
        });
      } else if (!act.scenes.length) {
        const scene = makeScene(act._heading || act.actTitle || '');
        normalizedActs.push({
          actTitle: act.actTitle || scene.numberUk || 'Номер',
          actTitleOriginal: act.actTitleOriginal || '',
          scenes: [{ ...scene, title: scene.title || act.actTitleOriginal || '', number: '' }]
        });
      } else {
        normalizedActs.push({
          actTitle: act.actTitle,
          actTitleOriginal: act.actTitleOriginal || act.actTitle,
          scenes: act.scenes
        });
      }
    });
    acts.length = 0;
    acts.push(...normalizedActs);
  } else {
    acts.forEach(act => {
      if (!act.scenes.length) {
        const scene = makeScene('');
        if (act.actTitle) scene.numberUk = '';
        act.scenes.push(scene);
        warnings.push(`Дія «${act.actTitle || 'без назви'}» не мала сцени; створено порожню сцену.`);
      }
    });
  }

  // Прибираємо внутрішні поля й нормалізуємо сцени.
  acts.forEach(act => {
    delete act._implicitScene;
    act.scenes.forEach(scene => {
      delete scene._fromActHeading;
      if (!scene.number && scene.numberUk) scene.number = scene.numberUk;
      if (!scene.title && scene.titleUk) scene.title = scene.titleUk;
      delete scene._heading;
      delete scene._pieceCounter;
      // Номер без жодної репліки (або лише з ремарками/темпом) не має
      // зникати зі списку номерів: зберігаємо його окремим записом.
      const pieceHeadings = scene._pieceHeadings || [];
      const emptyPieces = pieceHeadings
        .filter(heading => !scene.lines.some(line => line._pieceIndex === heading.index && !line.isStageDirection && !line.isTempo))
        .map(({ index, ...piece }) => piece);
      if (emptyPieces.length) scene.emptyPieces = emptyPieces;
      delete scene._pieceHeadings;
      scene.lines.forEach(line => {
        if (line.isStageDirection || line.isTempo) delete line._pieceIndex;
      });
    });
  });

  buildWordsForLines(acts, glossary);

  const module = {
    format: fm.format || '',
    formatVersion,
    id,
    version,
    kind,
    chamberType,
    visibility,
    meta,
    roles,
    acts,
    glossary
  };

  const ok = errors.length === 0;
  let work = null;
  let actsData = [];
  if (ok) {
    const built = buildReaderShape(module);
    work = built.work;
    actsData = built.actsData;
  }
  return { ok, errors, warnings, module, work, actsData };
}

/**
 * Текстовий опис ключових полів для порівняння модулів.
 */
export function getModuleDisplayTitle(module) {
  if (!module) return '';
  return (module.meta && (module.meta.titleUk || module.meta.titleOriginal)) || module.id || '';
}
