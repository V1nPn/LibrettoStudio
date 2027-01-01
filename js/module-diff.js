/**
 * Людський (не технічний) опис відмінностей між двома модулями.
 *
 * Функція працює з об'єктами `module` з module-parser.js і не залежить
 * від DOM, тому її легко перевіряти окремо.
 */

function text(value) {
  return value === undefined || value === null ? '' : String(value).trim();
}

function quote(value) {
  const clean = text(value);
  if (!clean) return '—';
  const short = clean.length > 260 ? `${clean.slice(0, 257)}…` : clean;
  return `«${short}»`;
}

function same(a, b) {
  return text(a) === text(b);
}

function lineDisplay(line) {
  if (!line) return '';
  if (line.isTempo) return text(line.tempo);
  if (line.isStageDirection) {
    return `(${text(line.stageDirection)})`;
  }
  return text(line.sourceText);
}

function lineKey(line) {
  if (line.isTempo) return `tempo:${text(line.tempo)}`;
  if (line.isStageDirection) return `sd:${text(line.stageDirection)}|${text(line.stageDirectionOriginal)}`;
  return text(line.sourceText);
}

function sceneKey(scene) {
  return text(scene.numberUk) || text(scene.number) || text(scene.titleUk) || text(scene.title) || '';
}

function actKey(act) {
  return text(act.actTitle) || text(act.actTitleOriginal) || '';
}

function glossaryKey(entry) {
  return `${text(entry.word).toLowerCase()}\u0000${text(entry.context).toLowerCase()}`;
}

function lcsPairs(oldList, newList, keyFn) {
  const n = oldList.length;
  const m = newList.length;
  const dp = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
  const oldKeys = oldList.map(keyFn);
  const newKeys = newList.map(keyFn);
  for (let i = n - 1; i >= 0; i -= 1) {
    for (let j = m - 1; j >= 0; j -= 1) {
      if (oldKeys[i] !== '' && oldKeys[i] === newKeys[j]) {
        dp[i][j] = dp[i + 1][j + 1] + 1;
      } else {
        dp[i][j] = dp[i + 1][j] >= dp[i][j + 1] ? dp[i + 1][j] : dp[i][j + 1];
      }
    }
  }
  const pairs = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (oldKeys[i] !== '' && oldKeys[i] === newKeys[j]) {
      pairs.push({ oldIndex: i, newIndex: j });
      i += 1;
      j += 1;
    } else if (dp[i + 1][j] >= dp[i][j + 1]) {
      i += 1;
    } else {
      j += 1;
    }
  }
  return pairs;
}

/**
 * Повертає список пар { oldItem, newItem }. У межах «дірки» між
 * знайденими збігами елементи зіставляються за позицією, щоб зміна
 * заголовка сцени чи рядка показувалась як зміна, а не як видалення+додавання.
 */
function alignLists(oldList, newList, keyFn) {
  const oldItems = oldList || [];
  const newItems = newList || [];
  const matches = lcsPairs(oldItems, newItems, keyFn);
  const result = [];
  let oi = 0;
  let ni = 0;

  const emitGap = (oldEnd, newEnd) => {
    const oldGap = oldItems.slice(oi, oldEnd);
    const newGap = newItems.slice(ni, newEnd);
    const paired = Math.min(oldGap.length, newGap.length);
    for (let k = 0; k < paired; k += 1) result.push({ oldItem: oldGap[k], newItem: newGap[k] });
    for (let k = paired; k < oldGap.length; k += 1) result.push({ oldItem: oldGap[k], newItem: null });
    for (let k = paired; k < newGap.length; k += 1) result.push({ oldItem: null, newItem: newGap[k] });
  };

  matches.forEach(match => {
    emitGap(match.oldIndex, match.newIndex);
    result.push({ oldItem: oldItems[match.oldIndex], newItem: newItems[match.newIndex] });
    oi = match.oldIndex + 1;
    ni = match.newIndex + 1;
  });
  emitGap(oldItems.length, newItems.length);
  return result;
}

const META_LABELS = [
  ['titleUk', 'назву'],
  ['titleOriginal', 'оригінальну назву'],
  ['composer', 'композитора'],
  ['composerOriginal', 'оригінальне ім’я композитора'],
  ['librettist', 'автора лібрето'],
  ['librettistOriginal', 'оригінальне ім’я автора лібрето'],
  ['translator', 'автора українського перекладу'],
  ['translatorOriginal', 'оригінальне ім’я автора українського перекладу'],
  ['language', 'мову'],
  ['languageOriginal', 'оригінальну назву мови'],
  ['speechLang', 'код мови для озвучення'],
  ['catalogNumber', 'каталожний номер'],
  ['premiere', 'дані про прем’єру'],
  ['premiereOriginal', 'оригінальні дані про прем’єру'],
  ['source', 'джерело'],
  ['license', 'ліцензію']
];

const GLOSSARY_FIELD_LABELS = [
  ['literal', 'переклад'],
  ['ipa', 'вимову (IPA)'],
  ['base', 'лему'],
  ['pos', 'частину мови'],
  ['note', 'примітку'],
  ['fact', 'факт'],
  ['context', 'контекст']
];

function changeMessage(prefix, fieldLabel, oldValue, newValue) {
  const before = text(oldValue);
  const after = text(newValue);
  if (!before && after) return `${prefix}: додано ${fieldLabel} ${quote(after)}.`;
  if (before && !after) return `${prefix}: вилучено ${fieldLabel} (було ${quote(before)}).`;
  return `${prefix}: змінено ${fieldLabel} — було ${quote(before)}, стало ${quote(after)}.`;
}

export function diffModules(oldModule, newModule) {
  const groups = {
    metadata: [],
    roles: [],
    scenes: [],
    lines: [],
    translations: [],
    stageDirections: [],
    glossary: []
  };
  const counts = {
    metadata: 0,
    roles: 0,
    scenes: 0,
    linesAdded: 0,
    linesRemoved: 0,
    linesChanged: 0,
    translations: 0,
    stageDirections: 0,
    glossaryAdded: 0,
    glossaryRemoved: 0,
    glossaryChanged: 0
  };

  const oldMeta = (oldModule && oldModule.meta) || {};
  const newMeta = (newModule && newModule.meta) || {};
  META_LABELS.forEach(([key, label]) => {
    if (!same(oldMeta[key], newMeta[key])) {
      counts.metadata += 1;
      groups.metadata.push(changeMessage('У метаданих', label, oldMeta[key], newMeta[key]));
    }
  });
  const frontPairs = [
    ['kind', 'тип модуля'],
    ['chamberType', 'тип камерного твору'],
    ['visibility', 'видимість']
  ];
  frontPairs.forEach(([key, label]) => {
    if (!same(oldModule && oldModule[key], newModule && newModule[key])) {
      counts.metadata += 1;
      groups.metadata.push(changeMessage('У службових полях', label, oldModule && oldModule[key], newModule && newModule[key]));
    }
  });

  const oldRoleNames = new Map(((oldModule && oldModule.roles) || []).map(role => [role.id, role.nameUk || role.name || role.id]));
  const newRoleNames = new Map(((newModule && newModule.roles) || []).map(role => [role.id, role.nameUk || role.name || role.id]));

  alignLists(oldModule && oldModule.roles, newModule && newModule.roles, role => role.id).forEach(({ oldItem: oldRole, newItem: newRole }) => {
    if (!oldRole && newRole) {
      counts.roles += 1;
      groups.roles.push(`Додано партію ${quote(newRole.nameUk || newRole.name)}${newRole.voice ? ` (${newRole.voice})` : ''}.`);
      return;
    }
    if (oldRole && !newRole) {
      counts.roles += 1;
      groups.roles.push(`Вилучено партію ${quote(oldRole.nameUk || oldRole.name)}.`);
      return;
    }
    const changed = [];
    if (!same(oldRole.nameUk, newRole.nameUk)) changed.push(`назву партії — було ${quote(oldRole.nameUk)}, стало ${quote(newRole.nameUk)}`);
    if (!same(oldRole.name, newRole.name)) changed.push(`оригінальне ім’я — було ${quote(oldRole.name)}, стало ${quote(newRole.name)}`);
    if (!same(oldRole.voice, newRole.voice)) changed.push(`голос — було ${quote(oldRole.voice)}, стало ${quote(newRole.voice)}`);
    if (!same(oldRole.voiceOriginal, newRole.voiceOriginal)) changed.push(`голос оригіналу — було ${quote(oldRole.voiceOriginal)}, стало ${quote(newRole.voiceOriginal)}`);
    if (changed.length) {
      counts.roles += 1;
      groups.roles.push(`Змінено партію ${quote(newRole.nameUk || newRole.name)}: ${changed.join('; ')}.`);
    }
  });

  const whereScene = (actTitle, scene) => {
    const label = text(scene.numberUk) || text(scene.titleUk) || text(scene.title) || 'сцена';
    return actTitle ? `У сцені ${quote(label)} (${actTitle})` : `У сцені ${quote(label)}`;
  };

  const diffSceneLines = (actTitle, oldScene, newScene) => {
    const numberOf = (scene, line) => {
      if (line && line.num) return line.num;
      const idx = (scene && scene.lines || []).indexOf(line);
      return idx >= 0 ? idx + 1 : '—';
    };
    const pairs = alignLists(oldScene.lines, newScene.lines, lineKey);
    pairs.forEach(({ oldItem: oldLine, newItem: newLine }) => {
      if (!oldLine && newLine) {
        const where = whereScene(actTitle, newScene);
        counts.linesAdded += 1;
        if (newLine.isTempo) {
          groups.stageDirections.push(`${where}: додано темп ${quote(lineDisplay(newLine))}.`);
        } else if (newLine.isStageDirection) {
          groups.stageDirections.push(`${where}: додано ремарку ${quote(lineDisplay(newLine))}.`);
        } else {
          groups.lines.push(`${where}, рядок ${numberOf(newScene, newLine)}: додано рядок ${quote(lineDisplay(newLine))}.`);
        }
        return;
      }
      if (oldLine && !newLine) {
        const where = whereScene(actTitle, oldScene);
        counts.linesRemoved += 1;
        if (oldLine.isTempo) {
          groups.stageDirections.push(`${where}: вилучено темп ${quote(lineDisplay(oldLine))}.`);
        } else if (oldLine.isStageDirection) {
          groups.stageDirections.push(`${where}: вилучено ремарку ${quote(lineDisplay(oldLine))}.`);
        } else {
          groups.lines.push(`${where}, рядок ${numberOf(oldScene, oldLine)}: вилучено рядок ${quote(lineDisplay(oldLine))}.`);
        }
        return;
      }

      const where = whereScene(actTitle, newScene);
      const lineNo = newLine.num || oldLine.num || numberOf(newScene, newLine);
      if (!same(oldLine.sourceText, newLine.sourceText)) {
        counts.linesChanged += 1;
        groups.lines.push(`${where}, рядок ${lineNo}: виправлено оригінал — було ${quote(oldLine.sourceText)}, стало ${quote(newLine.sourceText)}.`);
      }
      if (!same(oldLine.meaning, newLine.meaning)) {
        counts.translations += 1;
        const prefix = `${where}, рядок ${lineNo}`;
        if (!text(oldLine.meaning) && text(newLine.meaning)) {
          groups.translations.push(`${prefix}: додано переклад ${quote(newLine.meaning)}.`);
        } else if (text(oldLine.meaning) && !text(newLine.meaning)) {
          groups.translations.push(`${prefix}: вилучено переклад (було ${quote(oldLine.meaning)}).`);
        } else {
          groups.translations.push(`${prefix}: виправлено переклад — було ${quote(oldLine.meaning)}, стало ${quote(newLine.meaning)}.`);
        }
      }
      const oldDir = [text(oldLine.stageDirection), text(oldLine.stageDirectionOriginal), text(oldLine.stageDirectionUk)].filter(Boolean).join(' | ');
      const newDir = [text(newLine.stageDirection), text(newLine.stageDirectionOriginal), text(newLine.stageDirectionUk)].filter(Boolean).join(' | ');
      if (!same(oldDir, newDir)) {
        counts.stageDirections += 1;
        groups.stageDirections.push(changeMessage(`${where}, рядок ${lineNo}: ремарка`, 'текст', oldDir, newDir));
      }
      if (!same(oldLine.tempo, newLine.tempo)) {
        counts.stageDirections += 1;
        groups.stageDirections.push(changeMessage(`${where}, рядок ${lineNo}: темп`, 'текст', text(oldLine.tempo), text(newLine.tempo)));
      }
      const oldRoles = (oldLine.roles || []).map(id => oldRoleNames.get(id) || id);
      const newRoles = (newLine.roles || []).map(id => newRoleNames.get(id) || id);
      if (!same(oldRoles.join(' + '), newRoles.join(' + '))) {
        counts.linesChanged += 1;
        groups.lines.push(`${where}, рядок ${lineNo}: змінено виконавців — було ${quote(oldRoles.join(' + ') || '—')}, стало ${quote(newRoles.join(' + ') || '—')}.`);
      }
    });
  };

  const oldActs = (oldModule && oldModule.acts) || [];
  const newActs = (newModule && newModule.acts) || [];
  alignLists(oldActs, newActs, actKey).forEach(({ oldItem: oldAct, newItem: newAct }) => {
    if (!oldAct && newAct) {
      counts.scenes += 1;
      const sceneCount = (newAct.scenes || []).length;
      groups.scenes.push(`Додано дію/розділ ${quote(newAct.actTitle || newAct.actTitleOriginal)} (${sceneCount} ${sceneCount === 1 ? 'сцена' : 'сцен'}).`);
      return;
    }
    if (oldAct && !newAct) {
      counts.scenes += 1;
      const sceneCount = (oldAct.scenes || []).length;
      groups.scenes.push(`Вилучено дію/розділ ${quote(oldAct.actTitle || oldAct.actTitleOriginal)} (${sceneCount} ${sceneCount === 1 ? 'сцена' : 'сцен'}).`);
      return;
    }
    const actTitle = newAct.actTitle || newAct.actTitleOriginal || oldAct.actTitle || '';
    if (!same(oldAct.actTitle, newAct.actTitle)) {
      counts.scenes += 1;
      groups.scenes.push(changeMessage('У структурі', 'назву дії/розділу', oldAct.actTitle, newAct.actTitle));
    }
    if (!same(oldAct.actTitleOriginal, newAct.actTitleOriginal)) {
      counts.scenes += 1;
      groups.scenes.push(changeMessage(`У дії ${quote(actTitle)}`, 'оригінальну назву', oldAct.actTitleOriginal, newAct.actTitleOriginal));
    }

    alignLists(oldAct.scenes, newAct.scenes, sceneKey).forEach(({ oldItem: oldScene, newItem: newScene }) => {
      if (!oldScene && newScene) {
        counts.scenes += 1;
        const lineCount = (newScene.lines || []).length;
        groups.scenes.push(`У ${actTitle ? `дії ${quote(actTitle)}` : 'модулі'} додано сцену ${quote(sceneKey(newScene) || newScene.titleUk || newScene.title)} (${lineCount} ${lineCount === 1 ? 'рядок' : 'рядків'}).`);
        return;
      }
      if (oldScene && !newScene) {
        counts.scenes += 1;
        const lineCount = (oldScene.lines || []).length;
        groups.scenes.push(`У ${actTitle ? `дії ${quote(actTitle)}` : 'модулі'} вилучено сцену ${quote(sceneKey(oldScene) || oldScene.titleUk || oldScene.title)} (${lineCount} ${lineCount === 1 ? 'рядок' : 'рядків'}).`);
        return;
      }

      const where = whereScene(actTitle, newScene);
      if (!same(oldScene.numberUk, newScene.numberUk)) {
        counts.scenes += 1;
        groups.scenes.push(changeMessage(where, 'номер сцени', oldScene.numberUk, newScene.numberUk));
      }
      if (!same(oldScene.number, newScene.number)) {
        counts.scenes += 1;
        groups.scenes.push(changeMessage(where, 'оригінальний номер сцени', oldScene.number, newScene.number));
      }
      if (!same(oldScene.titleUk, newScene.titleUk)) {
        counts.scenes += 1;
        groups.scenes.push(changeMessage(where, 'назву сцени', oldScene.titleUk, newScene.titleUk));
      }
      if (!same(oldScene.title, newScene.title)) {
        counts.scenes += 1;
        groups.scenes.push(changeMessage(where, 'оригінальну назву сцени', oldScene.title, newScene.title));
      }
      if (!same(oldScene.settingUk, newScene.settingUk) || !same(oldScene.settingOriginal, newScene.settingOriginal)) {
        counts.scenes += 1;
        groups.scenes.push(changeMessage(`${where}: місце дії`, 'опис', oldScene.settingUk || oldScene.settingOriginal, newScene.settingUk || newScene.settingOriginal));
      }
      diffSceneLines(actTitle, oldScene, newScene);
    });
  });

  alignLists(oldModule && oldModule.glossary, newModule && newModule.glossary, glossaryKey).forEach(({ oldItem: oldEntry, newItem: newEntry }) => {
    if (!oldEntry && newEntry) {
      counts.glossaryAdded += 1;
      groups.glossary.push(`Додано слово ${quote(newEntry.word)}${text(newEntry.literal) ? `: ${quote(newEntry.literal)}` : ''}.`);
      return;
    }
    if (oldEntry && !newEntry) {
      counts.glossaryRemoved += 1;
      groups.glossary.push(`Вилучено слово ${quote(oldEntry.word)}${text(oldEntry.literal) ? ` (${quote(oldEntry.literal)})` : ''}.`);
      return;
    }
    GLOSSARY_FIELD_LABELS.forEach(([key, label]) => {
      if (!same(oldEntry[key], newEntry[key])) {
        counts.glossaryChanged += 1;
        groups.glossary.push(changeMessage(`У словнику для слова ${quote(newEntry.word)}`, label, oldEntry[key], newEntry[key]));
      }
    });
  });

  const groupDefs = [
    { id: 'metadata', title: 'Метадані', items: groups.metadata },
    { id: 'roles', title: 'Дійові особи', items: groups.roles },
    { id: 'scenes', title: 'Дії, сцени й місце дії', items: groups.scenes },
    { id: 'lines', title: 'Оригінальний текст', items: groups.lines },
    { id: 'translations', title: 'Переклади', items: groups.translations },
    { id: 'stageDirections', title: 'Ремарки', items: groups.stageDirections },
    { id: 'glossary', title: 'Словничок', items: groups.glossary }
  ].map(group => ({ ...group, total: group.items.length }));

  const totalChanges = groupDefs.reduce((sum, group) => sum + group.total, 0);
  const oldVersion = oldModule ? oldModule.version : 0;
  const newVersion = newModule ? newModule.version : 0;
  const versionWarning = totalChanges > 0 && newVersion <= oldVersion
    ? `Номер версії не збільшено (було ${oldVersion}, стало ${newVersion}). Зміни все одно можна встановити.`
    : '';

  return {
    hasChanges: totalChanges > 0,
    totalChanges,
    counts,
    groups: groupDefs.filter(group => group.total > 0),
    oldVersion,
    newVersion,
    versionWarning
  };
}
