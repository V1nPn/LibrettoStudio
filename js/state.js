import { FALLBACK_CATALOG, STORAGE_KEY, UI_STATE_KEY, CHAMBER_STATE_KEY } from './config.js';

export function loadJSON(key, fallback) {
  try {
    const raw = localStorage.getItem(key);
    return raw ? JSON.parse(raw) : fallback;
  } catch (e) {
    return fallback;
  }
}

export function saveJSON(key, val) {
  try {
    localStorage.setItem(key, JSON.stringify(val));
  } catch (e) {}
}

export let DB = FALLBACK_CATALOG;
export let catalogLoadedFromServer = false;
export const loadedActsCache = new Map();
// Стан завантаження файлів дій: file -> { status: 'loading'|'loaded'|'error', error, promise }.
// Потрібен, щоб відрізняти «ще вантажиться» / «помилка мережі» від справді порожньої сцени.
export const actLoadStates = new Map();
// Один спільний маніфест для всіх опер: ключі — мова + нормалізована словоформа.
export const audioManifestCache = { manifest: null, promise: null, failedAt: 0 };

export let themeTransitionTimer = null;
export let mobileSheetScrollY = 0;

export const savedUI = loadJSON(UI_STATE_KEY, {});
export const state = {
  theme: savedUI.theme === 'light' ? 'light' : 'dark', // 'paper' з попередніх версій → темна
  screen: savedUI.screen || 'home',
  readerMode: false, // режим читання (лише телефон, не зберігається)
  searchQuery: '',
  ariaSearchQuery: '',
  expandedAriaOperas: new Set(Array.isArray(savedUI.expandedAriaOperas) ? savedUI.expandedAriaOperas.filter(Boolean) : []),
  expandedSceneNumberGroups: new Set(Array.isArray(savedUI.expandedSceneNumberGroups) ? savedUI.expandedSceneNumberGroups.filter(Boolean) : []),
  pendingPieceScroll: null, // { sceneId, pieceId, lineId } — прокрутити до блоку після відкриття сцени
  pieceView: null, // { operaId, sceneId, pieceId, lineId, title, kindLabel } — режим перегляду одного номера
  scenesScrollY: 0,
  restoreScenesScrollY: false,
  languageFilter: savedUI.languageFilter || 'Усі',
  selectedOperaId: savedUI.selectedOperaId || 'mozart-figaro',
  selectedSceneId: savedUI.selectedSceneId || '',
  selectedChamberId: savedUI.selectedChamberId || '',
  selectedChamberSceneId: savedUI.selectedChamberSceneId || '',
  selectedRoleId: savedUI.selectedRoleId || 'all',
  dimOtherRoles: savedUI.dimOtherRoles !== undefined ? Boolean(savedUI.dimOtherRoles) : true,
  labelMode: savedUI.labelMode === 'original' ? 'original' : 'uk',
  readMode: savedUI.readMode === 'role' ? 'role' : 'all',
  sceneSort: savedUI.sceneSort === 'number' ? 'number' : 'scene',
  catalogSection: ['chamber', 'arias', 'local'].includes(savedUI.catalogSection) ? savedUI.catalogSection : 'opera',
  chamberTypeFilter: ['cycle', 'romance', 'scenic-cantata'].includes(savedUI.chamberTypeFilter) ? savedUI.chamberTypeFilter : 'all',
  chamberView: savedUI.chamberView === 'selection' ? 'selection' : 'numbers',
  chamberSelectionEnabled: savedUI.chamberSelectionEnabled === true,
  operaPieceFilter: ['aria', 'recitative', 'ensemble'].includes(savedUI.operaPieceFilter) ? savedUI.operaPieceFilter : 'all',
  showHidden: false,
  pendingHighlightLineId: null,
  activeWordFlatIndex: null,
  returnToArias: false, // тимчасово: reader відкрито з розділу «Арії»
  returnToLocal: savedUI.returnToLocal === true, // читалка відкрита з локальної бібліотеки
  currentLoadedAct: null,
  progress: loadJSON(STORAGE_KEY, {})
};

// Тимчасовий стан розгорнутих прихованих блоків (не персистимо).
export const expandedHiddenBlocks = new Set();
export const actExpandState = new Map();

// Приховування номерів і добірка — це UI-стан, а не дані твору.
export const savedChamber = loadJSON(CHAMBER_STATE_KEY, {});
export const chamberState = {
  hidden: savedChamber && typeof savedChamber.hidden === 'object' && savedChamber.hidden ? savedChamber.hidden : {},
  selections: savedChamber && typeof savedChamber.selections === 'object' && savedChamber.selections ? savedChamber.selections : {}
};

export let activeAudio = null;
export function persistUI() {
  saveJSON(UI_STATE_KEY, {
    theme: state.theme,
    screen: state.screen,
    selectedOperaId: state.selectedOperaId,
    selectedSceneId: state.selectedSceneId,
    selectedChamberId: state.selectedChamberId,
    selectedChamberSceneId: state.selectedChamberSceneId,
    selectedRoleId: state.selectedRoleId,
    dimOtherRoles: state.dimOtherRoles,
    languageFilter: state.languageFilter,
    labelMode: state.labelMode,
    readMode: state.readMode,
    sceneSort: state.sceneSort,
    catalogSection: state.catalogSection,
    expandedAriaOperas: Array.from(state.expandedAriaOperas),
    expandedSceneNumberGroups: Array.from(state.expandedSceneNumberGroups || []),
    chamberTypeFilter: state.chamberTypeFilter,
    chamberView: state.chamberView,
    chamberSelectionEnabled: state.chamberSelectionEnabled,
    operaPieceFilter: state.operaPieceFilter,
    returnToLocal: state.returnToLocal
  });
}

export function isChamberSelectionMode() {
  return state.catalogSection === 'chamber' && state.chamberView === 'selection';
}

export function getEffectiveChamberView() {
  return state.catalogSection === 'chamber' && state.chamberView === 'selection' ? 'selection' : 'numbers';
}

export function persistChamberState() {
  saveJSON(CHAMBER_STATE_KEY, { hidden: chamberState.hidden, selections: chamberState.selections });
}

// initTheme(state.theme) is called from app.js after all modules are loaded.

if ('serviceWorker' in navigator) {
  // Якщо сторінка вже була під контролем старого SW, після активації нового
  // перезавантажуємось один раз, щоб одразу підхопити нові HTML/JS/CSS.
  // На першому встановленні controller був відсутній — перезавантаження не потрібне.
  const hadController = Boolean(navigator.serviceWorker.controller);
  let reloadingForUpdate = false;
  navigator.serviceWorker.addEventListener('controllerchange', () => {
    if (!hadController || reloadingForUpdate) return;
    reloadingForUpdate = true;
    window.location.reload();
  });
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('./sw.js', { updateViaCache: 'none' }).catch(() => {});
  });
}

/**
 * =========================================================================
 * 3. ДОПОМІЖНІ ФУНКЦІЇ
 * =========================================================================
 */

export function setDB(next) {
  if (!next || typeof next !== 'object') return;
  for (const k of Object.keys(next)) {
    DB[k] = next[k];
  }
  if (!Array.isArray(DB.operas)) DB.operas = [];
}
export function setCatalogLoadedFromServer(v) { catalogLoadedFromServer = v; }
export function setActiveAudio(v) { activeAudio = v; }
export function setThemeTransitionTimer(v) { themeTransitionTimer = v; }
export function setMobileSheetScrollY(v) { mobileSheetScrollY = v; }
