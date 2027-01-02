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
 *
 * Під активним коренем завжди лежить вартовий запис: «назад» із кореня
 * потрапляє на нього, а не виходить із застосунку. Застосунок показує підказку
 * й на короткий час прибирає вартового, тож повторний «назад» усе ж виходить.
 */
const HISTORY_KEY = 'librettoNav';
const NAV_VERSION = 2;
const DESKTOP_BREAKPOINT = 960;
const ROOT_BACK_WINDOW = 2000; // скільки чекаємо на повторний «назад» для виходу
// Позначка поточної сесії документа: записи з попередніх завантажень сторінки
// лишаються в історії браузера, але вже не належать застосунку.
const SESSION_ID = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;

let initialized = false;
let ready = false;
let isRestoring = false;
let restoreCallback = null;
let onRootBack = null;
let currentDepth = 0;
let currentSnapshot = null;
let currentSignature = '';
let currentOverlay = null; // { id, close, isOpen }
let pendingReset = null;
let restoreSeq = 0;
let scrollRaf = 0;
let onGuardBase = false;
let rootBackTimer = 0;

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
      sid: SESSION_ID,
      depth,
      snapshot: cloneSnapshot(snapshot),
      overlay: overlay || null
    }
  };
  delete entry.librettoBack; // залишок найстарішої реалізації
  return entry;
}

/** Вартовий запис під активним коренем: ловить «назад» на корені замість виходу. */
function makeBaseEntry(snapshot) {
  const prev = (history.state && typeof history.state === 'object') ? history.state : {};
  const entry = {
    ...prev,
    [HISTORY_KEY]: {
      v: NAV_VERSION,
      sid: SESSION_ID,
      depth: 0,
      snapshot: cloneSnapshot(snapshot),
      overlay: null,
      guard: true
    }
  };
  delete entry.librettoBack;
  return entry;
}

function getEntry() {
  const nav = history.state && history.state[HISTORY_KEY];
  return nav && nav.v === NAV_VERSION && nav.sid === SESSION_ID ? nav : null;
}

function isOnGuardBase() {
  if (onGuardBase) return true;
  const entry = getEntry();
  return !!(entry && entry.guard);
}

function clearRootBackTimer() {
  if (!rootBackTimer) return;
  clearTimeout(rootBackTimer);
  rootBackTimer = 0;
}

/** Знову ставить активний корінь поверх вартового запису. */
function rearmRoot(snapshot, depth, overlay) {
  clearRootBackTimer();
  onGuardBase = false;
  const snap = cloneSnapshot(snapshot || currentSnapshot || takeSnapshot());
  const level = Number.isInteger(depth) ? depth : currentDepth;
  history.pushState(makeEntry(snap, level, overlay || null), '', location.href);
}

function replaceCurrentEntry(snapshot, depth, overlay) {
  if (isOnGuardBase()) {
    // Не перезаписуємо вартовий запис: ставимо поверх нього новий активний.
    rearmRoot(snapshot, depth, overlay);
    return;
  }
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
  // На вартовому записі не чіпаємо history.state: його перезапише rearmRoot.
  if (isOnGuardBase()) return;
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

/** Проміжний рівень списку сцен/номерів під мобільною читалкою. */
function scenesSnapshotFrom(current) {
  return cloneSnapshot({
    ...current,
    screen: 'scenes',
    readerMode: false,
    pieceView: null,
    activeWordFlatIndex: null,
    returnToArias: false,
    scrollY: 0,
    readerScrollTop: 0
  });
}

/** Звичайний вигляд читалки для поточної сцени — ціль виходу з режиму читання. */
function readerSnapshotWithoutMode(current, previous) {
  const prev = previous || {};
  return cloneSnapshot({
    ...current,
    readerMode: false,
    activeWordFlatIndex: null,
    pieceView: current.pieceView ? { ...current.pieceView } : null,
    scrollY: Number.isFinite(prev.scrollY) ? prev.scrollY : 0,
    readerScrollTop: Number.isFinite(prev.readerScrollTop) ? prev.readerScrollTop : 0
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

  let depth = currentDepth + 1;
  // Зберігаємо актуальні поля попереднього запису (наприклад, змінений фільтр
  // чи прокрутку), щоб повернення відтворило його точно.
  if (currentSnapshot) {
    replaceCurrentEntry(currentSnapshot, currentDepth, null);
  }
  // На телефоні читалка завжди лежить поверх списку сцен/номерів свого твору,
  // навіть якщо її відкрили з головної («Продовжити читання») чи з пошуку.
  // Тоді «назад» із читалки стабільно веде до списку, а не то на головну, то в каталог.
  const previousScreen = currentSnapshot ? currentSnapshot.screen : '';
  const opensMobileReader = snap.screen === 'reader'
    && previousScreen !== 'scenes'
    && previousScreen !== 'reader'
    && !snap.returnToArias
    && window.innerWidth < DESKTOP_BREAKPOINT;
  if (opensMobileReader) {
    const scenes = scenesSnapshotFrom(snap);
    history.pushState(makeEntry(scenes, depth, null), '', location.href);
    depth += 1;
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

  // Якщо застосунок зараз на вартовому записі, спершу повертаємо активний корінь.
  if (isOnGuardBase()) rearmRoot(snap, currentDepth, null);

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

/**
 * «Назад» на корені: браузер перевів із активного кореня на вартовий запис.
 * Лишаємо користувача в застосунку й показуємо підказку. Вартового прибрано,
 * тож повторний «назад» протягом ROOT_BACK_WINDOW справді виходить із застосунку;
 * якщо повтору не було — rearmRoot знову ставить активний корінь поверх нього.
 */
function handleGuardBack(entry) {
  const target = cloneSnapshot(entry.snapshot || {});
  const targetSig = signatureOf(target);
  const hadOverlay = currentOverlay;
  if (hadOverlay) {
    currentOverlay = null;
    try { hadOverlay.close(); } catch (e) {}
  }
  // Зазвичай ми вже на корені; відновлюємо лише після стрибка історії з глибини.
  const needsRestore = currentDepth !== 0 || targetSig !== currentSignature || !!hadOverlay;

  clearRootBackTimer();
  onGuardBase = true;
  currentDepth = 0;

  if (needsRestore) {
    const seq = ++restoreSeq;
    setCurrent(target, 0, targetSig);
    isRestoring = true;
    Promise.resolve()
      .then(() => restoreCallback && restoreCallback(target))
      .catch(() => {})
      .finally(() => {
        if (seq !== restoreSeq) return;
        isRestoring = false;
      });
  }

  if (typeof onRootBack === 'function') {
    try { onRootBack(); } catch (e) {}
  }

  rootBackTimer = setTimeout(() => {
    rootBackTimer = 0;
    if (onGuardBase) rearmRoot();
  }, ROOT_BACK_WINDOW);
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
  if (!entry || entry.v !== NAV_VERSION || entry.sid !== SESSION_ID) {
    // Користувач вийшов за межі поточної сесії застосунку: або на попередню
    // сторінку (документ вивантажується), або на запис, що лишився в історії
    // від попереднього завантаження. Старі записи пропускаємо, щоб «назад»
    // не блукав екранами, яких уже немає в поточному стеку.
    if (entry && entry.v === NAV_VERSION) {
      currentOverlay = null;
      clearRootBackTimer();
      onGuardBase = false;
      history.back();
      return;
    }
    currentOverlay = null;
    clearRootBackTimer();
    onGuardBase = false;
    return;
  }

  if (entry.guard) {
    handleGuardBack(entry);
    return;
  }

  // Будь-який інший перехід (напр., «вперед» із вартового запису) знімає його стан.
  if (onGuardBase) {
    clearRootBackTimer();
    onGuardBase = false;
  }

  let target = cloneSnapshot(entry.snapshot || {});
  let targetSig = signatureOf(target);
  const hadOverlay = currentOverlay;

  if (hadOverlay) {
    currentOverlay = null;
    try { hadOverlay.close(); } catch (e) {}
  }

  // «Назад» із режиму читання завжди повертає звичайний вигляд тієї самої сцени
  // (з урахуванням свайпів у режимі), а не стрибає на головну чи список номерів.
  if (currentSnapshot && currentSnapshot.readerMode && !target.readerMode) {
    const normalized = readerSnapshotWithoutMode(currentSnapshot, target);
    const normalizedSig = signatureOf(normalized);
    if (target.screen === 'reader') {
      target = normalized;
      targetSig = normalizedSig;
      // Запис під режимом міг відставати від сцени після свайпів — синхронізуємо його.
      history.replaceState(makeEntry(target, entry.depth, entry.overlay), '', location.href);
    } else {
      // Якщо в стеку під режимом немає звичайного вигляду, ставимо його поверх
      // поточного запису, щоб перший «назад» усе одно закрив лише режим читання.
      const nextDepth = entry.depth + 1;
      currentDepth = nextDepth;
      currentOverlay = null;
      setCurrent(normalized, nextDepth, normalizedSig);
      history.pushState(makeEntry(normalized, nextDepth, null), '', location.href);
      const seq = ++restoreSeq;
      isRestoring = true;
      Promise.resolve()
        .then(() => restoreCallback && restoreCallback(normalized))
        .catch(() => {})
        .finally(() => {
          if (seq !== restoreSeq) return;
          isRestoring = false;
        });
      return;
    }
  }

  // Повернення зі звичайної читалки до списку сцен/номерів: список має
  // показувати поточний твір і номер, навіть якщо в читалці їх перемкнули.
  if (currentSnapshot && currentSnapshot.screen === 'reader' && target.screen === 'scenes'
      && !entry.overlay && target.catalogSection === currentSnapshot.catalogSection) {
    const synced = cloneSnapshot({
      ...target,
      selectedOperaId: currentSnapshot.selectedOperaId,
      selectedChamberId: currentSnapshot.selectedChamberId,
      selectedSceneId: currentSnapshot.selectedSceneId,
      selectedChamberSceneId: currentSnapshot.selectedChamberSceneId,
      selectedRoleId: currentSnapshot.selectedRoleId,
      readMode: currentSnapshot.readMode,
      chamberView: currentSnapshot.chamberView,
      chamberSelectionEnabled: currentSnapshot.chamberSelectionEnabled,
      returnToArias: currentSnapshot.returnToArias,
      returnToLocal: currentSnapshot.returnToLocal
    });
    target = synced;
    targetSig = signatureOf(synced);
    history.replaceState(makeEntry(target, entry.depth, entry.overlay), '', location.href);
  }

  // Закриття накладки: цільовий запис — та сама сторінка без накладки.
  if (hadOverlay && !entry.overlay && targetSig === currentSignature) {
    setCurrent(target, entry.depth, targetSig);
    // Накладку, відтворену кроком «вперед» з історії, закриваємо зі знімка:
    // живого обробника в неї немає, тож без відновлення екрана картка слова
    // лишалася б відкритою, а наступний «назад» уже вів би на інший екран.
    if (hadOverlay.restored) {
      const seq = ++restoreSeq;
      isRestoring = true;
      Promise.resolve()
        .then(() => restoreCallback && restoreCallback(target))
        .catch(() => {})
        .finally(() => {
          if (seq !== restoreSeq) return;
          isRestoring = false;
        });
    }
    return;
  }

  // Рух уперед в історії на запис-накладку: відтворюємо стан, але без
  // живого обробника закриття (наступний «назад» просто поверне рівень).
  const seq = ++restoreSeq;
  currentDepth = entry.depth;
  currentOverlay = entry.overlay && !hadOverlay
    ? { id: entry.overlay, close: () => {}, isOpen: null, restored: true }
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

export function initNavHistory(onRestore, options = {}) {
  if (initialized) return;
  initialized = true;
  restoreCallback = typeof onRestore === 'function' ? onRestore : null;
  onRootBack = options && typeof options.onRootBack === 'function' ? options.onRootBack : null;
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
  currentOverlay = null;
  onGuardBase = false;

  const crumbs = current.screen === 'home' ? [cloneSnapshot(current)] : buildBootCrumbs(current);
  const root = cloneSnapshot(crumbs[0]);

  // Вартовий запис під коренем: «назад» із головної не виходить із застосунку.
  history.replaceState(makeBaseEntry(root), '', location.href);
  // Активний корінь і решта ланцюжка будуються вже поверх нього.
  history.pushState(makeEntry(root, 0, null), '', location.href);
  for (let i = 1; i < crumbs.length; i += 1) {
    history.pushState(makeEntry(crumbs[i], i, null), '', location.href);
  }
  const last = crumbs[crumbs.length - 1];
  setCurrent(last, crumbs.length - 1, signatureOf(last));
  ready = true;
}
