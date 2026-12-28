import { state } from './state.js';

/**
 * Навігація застосунку поверх історії браузера.
 *
 * Кожен смисловий рівень (головна → каталог → твір → читалка → режим читання)
 * має власний запис історії зі знімком стану. Кнопка «назад» у браузері,
 * системний жест і Esc поводяться однаково: повертають рівень, з якого прийшли.
 * Перемикання фільтрів, ролей, сцен усередині читалки та вибір іншого твору
 * на тому самому рівні лише оновлює поточний знімок, не додаючи зайвих кроків.
 *
 * Панелі (налаштування, картка слова, діалоги) — окремі записи-накладки:
 * перший «назад» закриває накладку, наступний — повертає на попередній екран.
 */
const HISTORY_KEY = 'librettoNav';
const NAV_VERSION = 2;
const DESKTOP_BREAKPOINT = 960;

let initialized = false;
let ready = false;
let isRestoring = false;
let restoreCallback = null;
let currentDepth = 0;
let currentSnapshot = null;
let currentSignature = '';
let currentOverlay = null; // { id, close, isOpen }
let pendingReset = null;
let restoreSeq = 0;
let scrollRaf = 0;

function getWindowScrollTop() {
  return Math.max(0, window.scrollY || window.pageYOffset || document.documentElement.scrollTop || 0);
}

function getReaderScrollTop() {
  const reader = document.getElementById('desktop-reader');
  return reader ? Math.max(0, reader.scrollTop || 0) : 0;
}

function cloneSnapshot(snap) {
  if (!snap) return {};
  return {
    ...snap,
    pieceView: snap.pieceView ? { ...snap.pieceView } : null,
    expandedAriaOperas: Array.isArray(snap.expandedAriaOperas) ? [...snap.expandedAriaOperas] : [],
    expandedSceneNumberGroups: Array.isArray(snap.expandedSceneNumberGroups) ? [...snap.expandedSceneNumberGroups] : []
  };
}

/**
 * Знімок усього, що потрібно, щоб відтворити екран без перезавантаження.
 * Глобальні налаштування (тема, підписи, розмір шрифту) сюди не входять.
 */
export function takeSnapshot() {
  return cloneSnapshot({
    screen: state.screen,
    catalogSection: state.catalogSection,
    selectedOperaId: state.selectedOperaId,
    selectedSceneId: state.selectedSceneId,
    selectedChamberId: state.selectedChamberId,
    selectedChamberSceneId: state.selectedChamberSceneId,
    selectedRoleId: state.selectedRoleId,
    readMode: state.readMode,
    operaPieceFilter: state.operaPieceFilter,
    chamberTypeFilter: state.chamberTypeFilter,
    chamberView: state.chamberView,
    chamberSelectionEnabled: state.chamberSelectionEnabled,
    showHidden: !!state.showHidden,
    returnToArias: !!state.returnToArias,
    returnToLocal: !!state.returnToLocal,
    readerMode: !!state.readerMode,
    pieceView: state.pieceView ? { ...state.pieceView } : null,
    activeWordFlatIndex: Number.isInteger(state.activeWordFlatIndex) ? state.activeWordFlatIndex : null,
    searchQuery: state.searchQuery || '',
    ariaSearchQuery: state.ariaSearchQuery || '',
    expandedAriaOperas: Array.from(state.expandedAriaOperas || []),
    expandedSceneNumberGroups: Array.from(state.expandedSceneNumberGroups || []),
    scrollY: getWindowScrollTop(),
    readerScrollTop: getReaderScrollTop()
  });
}

/** Підпис рівня навігації: зміна будь-якого поля = новий крок «назад». */
function signatureOf(snap) {
  return JSON.stringify([
    snap.screen,
    snap.catalogSection,
    snap.returnToArias ? 1 : 0,
    snap.returnToLocal ? 1 : 0,
    snap.readerMode ? 1 : 0,
    snap.chamberView,
    snap.chamberSelectionEnabled ? 1 : 0
  ]);
}

function makeEntry(snapshot, depth, overlay) {
  const prev = (history.state && typeof history.state === 'object') ? history.state : {};
  const entry = {
    ...prev,
    [HISTORY_KEY]: {
      v: NAV_VERSION,
      depth,
      snapshot: cloneSnapshot(snapshot),
      overlay: overlay || null
    }
  };
  delete entry.librettoBack; // залишок найстарішої реалізації
  return entry;
}

function getEntry() {
  const nav = history.state && history.state[HISTORY_KEY];
  return nav && nav.v === NAV_VERSION ? nav : null;
}

function replaceCurrentEntry(snapshot, depth, overlay) {
  history.replaceState(makeEntry(snapshot, depth, overlay), '', location.href);
}

function setCurrent(snapshot, depth, signature) {
  currentSnapshot = cloneSnapshot(snapshot);
  currentDepth = depth;
  currentSignature = signature;
}

function rememberScroll() {
  scrollRaf = 0;
  if (!ready || !currentSnapshot) return;
  const y = getWindowScrollTop();
  const readerTop = getReaderScrollTop();
  if (currentSnapshot.scrollY === y && currentSnapshot.readerScrollTop === readerTop) return;
  currentSnapshot.scrollY = y;
  currentSnapshot.readerScrollTop = readerTop;
  const entry = getEntry();
  if (!entry) return;
  const snapshot = cloneSnapshot(entry.snapshot || currentSnapshot);
  snapshot.scrollY = y;
  snapshot.readerScrollTop = readerTop;
  history.replaceState(makeEntry(snapshot, entry.depth, entry.overlay), '', location.href);
}

function scheduleScrollRemember() {
  if (scrollRaf || !ready) return;
  scrollRaf = requestAnimationFrame(rememberScroll);
}

function sameLevel(snap) {
  return signatureOf(snap) === currentSignature;
}

function homeSnapshotFrom(current) {
  const base = cloneSnapshot(current || takeSnapshot());
  return {
    ...base,
    screen: 'home',
    readerMode: false,
    pieceView: null,
    activeWordFlatIndex: null,
    returnToArias: false,
    returnToLocal: false,
    searchQuery: '',
    ariaSearchQuery: '',
    scrollY: 0,
    readerScrollTop: 0
  };
}

function catalogSnapshotFrom(current, section, extra = {}) {
  return cloneSnapshot({
    ...current,
    ...extra,
    screen: 'catalog',
    catalogSection: section,
    readerMode: false,
    pieceView: null,
    activeWordFlatIndex: null,
    returnToArias: false,
    returnToLocal: false,
    searchQuery: '',
    ariaSearchQuery: '',
    chamberView: 'numbers',
    chamberSelectionEnabled: false,
    scrollY: 0,
    readerScrollTop: 0
  });
}

/**
 * Після перезавантаження на глибокому екрані будує ланцюжок
 * головна → каталог → твір → читалка, щоб «назад» ішов по кроках.
 */
function buildBootCrumbs(current) {
  const home = homeSnapshotFrom(current);
  if (current.screen === 'home') return [home];

  const crumbs = [home];
  const desktop = window.innerWidth >= DESKTOP_BREAKPOINT;
  const section = current.catalogSection;
  const cleanCurrent = cloneSnapshot({ ...current, scrollY: 0, readerScrollTop: 0, readerMode: !!current.readerMode });

  const scenesSnapshot = (catalogSection) => cloneSnapshot({
    ...cleanCurrent,
    screen: 'scenes',
    catalogSection,
    readerMode: false,
    pieceView: null,
    activeWordFlatIndex: null,
    returnToArias: false,
    scrollY: 0,
    readerScrollTop: 0
  });

  if (section === 'arias') {
    crumbs.push(catalogSnapshotFrom(current, 'arias'));
    if (current.screen !== 'catalog') crumbs.push(cleanCurrent);
    return crumbs;
  }

  if (section === 'local' || current.returnToLocal) {
    crumbs.push(catalogSnapshotFrom(current, 'local'));
    if (current.screen === 'catalog') return crumbs;
    if (section === 'chamber') {
      if (!desktop) crumbs.push(scenesSnapshot('chamber'));
      crumbs.push(cleanCurrent);
      return crumbs;
    }
    if (!desktop && current.screen === 'reader') crumbs.push(scenesSnapshot('opera'));
    crumbs.push(cleanCurrent);
    return crumbs;
  }

  if (section === 'chamber') {
    crumbs.push(catalogSnapshotFrom(current, 'chamber'));
    if (current.screen === 'catalog') return crumbs;
    if (!desktop && current.screen === 'reader') {
      crumbs.push(scenesSnapshot('chamber'));
    }
    crumbs.push(cleanCurrent);
    return crumbs;
  }

  if (current.returnToArias) {
    crumbs.push(catalogSnapshotFrom(current, 'arias'));
    crumbs.push(cleanCurrent);
    return crumbs;
  }

  crumbs.push(catalogSnapshotFrom(current, 'opera'));
  if (current.screen === 'catalog') return crumbs;
  if (!desktop && current.screen === 'reader') {
    crumbs.push(scenesSnapshot('opera'));
  }
  crumbs.push(cleanCurrent);
  return crumbs;
}

/**
 * Викликається після кожного render(): якщо користувач перейшов на інший
 * рівень, додає запис історії; якщо це той самий рівень (фільтр, інша сцена,
 * інший твір у сайдбарі) — оновлює поточний знімок.
 */
export function noteNavigation() {
  if (!ready || isRestoring) return;
  const snap = takeSnapshot();
  const sig = signatureOf(snap);

  if (sig === currentSignature) {
    // Якщо накладка (налаштування, картка слова, діалог) зникла під час
    // перемалювання — прибираємо її запис, не змінюючи глибину.
    if (currentOverlay && typeof currentOverlay.isOpen === 'function' && !currentOverlay.isOpen()) {
      currentOverlay = null;
    }
    setCurrent(snap, currentDepth, sig);
    replaceCurrentEntry(snap, currentDepth, currentOverlay ? currentOverlay.id : null);
    return;
  }

  // Перехід на інший рівень під час відкритої накладки: закриваємо накладку
  // й перетворюємо її запис на новий рівень (запис під нею — попередній екран).
  if (currentOverlay) {
    const overlay = currentOverlay;
    currentOverlay = null;
    try { overlay.close(); } catch (e) {}
    const next = cloneSnapshot(snap);
    setCurrent(next, currentDepth, sig);
    replaceCurrentEntry(next, currentDepth, null);
    return;
  }

  const depth = currentDepth + 1;
  // Зберігаємо актуальні поля попереднього запису (наприклад, змінений фільтр
  // чи прокрутку), щоб повернення відтворило його точно.
  if (currentSnapshot) {
    replaceCurrentEntry(currentSnapshot, currentDepth, null);
  }
  const next = cloneSnapshot(snap);
  setCurrent(next, depth, sig);
  history.pushState(makeEntry(next, depth, null), '', location.href);
}

/** Оновити поточний запис без нового кроку (наприклад, після свайпу сцени). */
export function syncNavSnapshot() {
  if (!ready || isRestoring) return;
  const snap = takeSnapshot();
  const sig = signatureOf(snap);
  if (sig !== currentSignature) {
    noteNavigation();
    return;
  }
  setCurrent(snap, currentDepth, sig);
  replaceCurrentEntry(snap, currentDepth, currentOverlay ? currentOverlay.id : null);
}

/**
 * Відкрити накладку як окремий крок історії.
 * Якщо накладка того самого типу вже відкрита (перемикання слова, повторне
 * відкриття меню) — оновлюємо її запис, а не додаємо новий.
 */
export function pushOverlay(id, closeFn, isOpen) {
  if (!ready || isRestoring) return false;
  const overlay = {
    id,
    close: typeof closeFn === 'function' ? closeFn : () => {},
    isOpen: typeof isOpen === 'function' ? isOpen : null
  };
  const snap = takeSnapshot();

  if (currentOverlay) {
    currentOverlay = overlay;
    setCurrent(snap, currentDepth, currentSignature);
    replaceCurrentEntry(snap, currentDepth, id);
    return true;
  }

  currentOverlay = overlay;
  currentSignature = signatureOf(snap);
  currentDepth += 1;
  setCurrent(snap, currentDepth, currentSignature);
  history.pushState(makeEntry(snap, currentDepth, id), '', location.href);
  return true;
}

/**
 * Головна кнопка бренду: переходить на головну й прибирає стек кроків,
 * щоб наступний «назад» уже виходив із застосунку, а не повертав у меню.
 */
export function resetToHome(runHome) {
  if (!ready) {
    runHome();
    return;
  }
  if (currentDepth === 0 && !currentOverlay) {
    isRestoring = true;
    try { runHome(); } finally { isRestoring = false; }
    const snap = takeSnapshot();
    setCurrent(snap, 0, signatureOf(snap));
    currentOverlay = null;
    replaceCurrentEntry(snap, 0, null);
    return;
  }
  pendingReset = runHome;
  history.go(-currentDepth);
}

/** Кнопка/жест «назад» усередині застосунку. На головній — no-op. */
export function requestBack() {
  if (!ready) return false;
  const entry = getEntry();
  const canGoBack = (entry && entry.depth > 0) || !!currentOverlay;
  if (!canGoBack) return false;
  history.back();
  return true;
}

function handlePopState(event) {
  if (!initialized) return;

  // Скидання стеку (кнопка «Головна»): історія вже перемотана на корінь.
  if (pendingReset) {
    const runHome = pendingReset;
    pendingReset = null;
    if (currentOverlay) {
      const overlay = currentOverlay;
      currentOverlay = null;
      try { overlay.close(); } catch (e) {}
    }
    isRestoring = true;
    try { runHome(); } catch (e) {}
    const snap = takeSnapshot();
    currentOverlay = null;
    setCurrent(snap, 0, signatureOf(snap));
    replaceCurrentEntry(snap, 0, null);
    isRestoring = false;
    return;
  }

  const entry = event.state && event.state[HISTORY_KEY];
  if (!entry || entry.v !== NAV_VERSION) {
    // Користувач вийшов за межі застосунку (сторінка зазвичай вивантажується).
    currentOverlay = null;
    return;
  }

  const target = cloneSnapshot(entry.snapshot || {});
  const targetSig = signatureOf(target);
  const hadOverlay = currentOverlay;

  if (hadOverlay) {
    currentOverlay = null;
    try { hadOverlay.close(); } catch (e) {}
  }

  // Закриття накладки: цільовий запис — та сама сторінка без накладки.
  if (hadOverlay && !entry.overlay && targetSig === currentSignature) {
    setCurrent(target, entry.depth, targetSig);
    return;
  }

  // Рух уперед в історії на запис-накладку: відтворюємо стан, але без
  // живого обробника закриття (наступний «назад» просто поверне рівень).
  const seq = ++restoreSeq;
  currentDepth = entry.depth;
  currentOverlay = entry.overlay && !hadOverlay
    ? { id: entry.overlay, close: () => {}, isOpen: null }
    : null;
  setCurrent(target, entry.depth, targetSig);
  isRestoring = true;
  Promise.resolve()
    .then(() => restoreCallback && restoreCallback(target))
    .catch(() => {})
    .finally(() => {
      if (seq !== restoreSeq) return;
      isRestoring = false;
    });
}

export function initNavHistory(onRestore) {
  if (initialized) return;
  initialized = true;
  restoreCallback = typeof onRestore === 'function' ? onRestore : null;
  if ('scrollRestoration' in history) history.scrollRestoration = 'manual';

  window.addEventListener('popstate', handlePopState);
  window.addEventListener('scroll', scheduleScrollRemember, { passive: true });
  document.addEventListener('scroll', (event) => {
    if (event.target && event.target.id === 'desktop-reader') scheduleScrollRemember();
  }, true);
}

/**
 * Викликається один раз після завершення boot-рендеру: фіксує поточний екран
 * як корінь (або будує ланцюжок до нього) і вмикає запис навігації.
 */
export function finalizeNavBoot() {
  if (!initialized || ready) return;
  const current = takeSnapshot();

  if (current.screen === 'home') {
    currentOverlay = null;
    setCurrent(current, 0, signatureOf(current));
    replaceCurrentEntry(current, 0, null);
    ready = true;
    return;
  }

  const crumbs = buildBootCrumbs(current);
  currentOverlay = null;
  replaceCurrentEntry(crumbs[0], 0, null);
  for (let i = 1; i < crumbs.length; i += 1) {
    history.pushState(makeEntry(crumbs[i], i, null), '', location.href);
  }
  const last = crumbs[crumbs.length - 1];
  setCurrent(last, crumbs.length - 1, signatureOf(last));
  ready = true;
}
