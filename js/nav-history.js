import { state } from './state.js';

/**
 * Внутрішня історія навігації без зміни URL (deep links — окремий етап).
 *
 * Кожен навігаційний крок зберігає знімок стану в history.state під тим самим
 * URL. Жест «назад»/кнопка браузера викликає popstate, і ми відновлюємо
 * попередній екран через звичайні дії застосунку — без перезавантаження.
 */
const HISTORY_KEY = 'librettoNav';
let currentId = 0;
let restoreCallback = null;

function snapshot() {
  return {
    catalogSection: state.catalogSection,
    screen: state.screen,
    selectedOperaId: state.selectedOperaId,
    selectedSceneId: state.selectedSceneId,
    selectedChamberId: state.selectedChamberId,
    selectedChamberSceneId: state.selectedChamberSceneId,
    chamberView: state.chamberView,
    wordIndex: state.activeWordFlatIndex
  };
}

function writeEntry(id, snap, method) {
  const prev = (history.state && typeof history.state === 'object') ? history.state : {};
  const entry = { ...prev, [HISTORY_KEY]: { id, snapshot: snap } };
  if (method === 'push') history.pushState(entry, '', location.href);
  else history.replaceState(entry, '', location.href);
}

export function initNavHistory(restoreFn) {
  restoreCallback = typeof restoreFn === 'function' ? restoreFn : null;
  const existing = history.state && history.state[HISTORY_KEY];
  if (existing && Number.isInteger(existing.id)) {
    currentId = existing.id;
  } else {
    currentId = 0;
  }
  // Оновлюємо знімок поточного запису: після перезавантаження він міг застаріти.
  writeEntry(currentId, snapshot(), 'replace');
  window.addEventListener('popstate', (event) => {
    const nav = event.state && event.state[HISTORY_KEY];
    if (!nav) return; // початковий запис / інший сайт — даємо браузеру вийти з додатка
    currentId = nav.id;
    if (restoreCallback) restoreCallback(nav.snapshot || null);
  });
}

/** mode: 'push' (новий крок), 'replace' (оновлюємо поточний), 'none' (нічого). */
export function recordNavStep(mode) {
  const m = mode || 'push';
  if (m === 'none') return;
  if (m === 'replace') {
    writeEntry(currentId, snapshot(), 'replace');
    return;
  }
  currentId += 1;
  writeEntry(currentId, snapshot(), 'push');
}

export function getCurrentSnapshot() {
  const st = history.state;
  return (st && st[HISTORY_KEY] && st[HISTORY_KEY].snapshot) || null;
}

export function hasPrevNavStep() {
  return currentId > 0;
}

export function goBackNavStep() {
  if (!hasPrevNavStep()) return false;
  history.back();
  return true;
}
