import { state } from './state.js';

/**
 * Внутрішня історія навігації без зміни URL (deep links — окремий етап).
 *
 * Кожен навігаційний крок зберігає знімок стану в history.state під тим самим
 * URL. Жест «назад»/кнопка браузера викликає popstate, і ми відновлюємо
 * попередній екран через звичайні дії застосунку — без перезавантаження.
 */
const HISTORY_KEY = 'librettoNav';
const SCROLL_TOP_THRESHOLD = 80;
let currentId = 0;
let restoreCallback = null;
let isRestoring = false;

function getScrollTop() {
  const desktopReader = document.getElementById('desktop-reader');
  const readerTop = desktopReader ? (desktopReader.scrollTop || 0) : 0;
  const winTop = window.scrollY || document.documentElement.scrollTop || 0;
  return Math.max(readerTop, winTop);
}

function smoothScrollToTop() {
  const desktopReader = document.getElementById('desktop-reader');
  if (desktopReader && desktopReader.scrollTop > 0) {
    desktopReader.scrollTo({ top: 0, behavior: 'smooth' });
  }
  if ((window.scrollY || document.documentElement.scrollTop || 0) > 0) {
    window.scrollTo({ top: 0, behavior: 'smooth' });
  }
}

function snapshot() {
  return {
    catalogSection: state.catalogSection,
    screen: state.screen,
    selectedOperaId: state.selectedOperaId,
    selectedSceneId: state.selectedSceneId,
    selectedChamberId: state.selectedChamberId,
    selectedChamberSceneId: state.selectedChamberSceneId,
    chamberView: state.chamberView,
    wordIndex: state.activeWordFlatIndex,
    selectedRoleId: state.selectedRoleId,
    readMode: state.readMode,
    operaPieceFilter: state.operaPieceFilter
  };
}

const SNAPSHOT_KEYS = ['catalogSection', 'screen', 'selectedOperaId', 'selectedSceneId', 'selectedChamberId', 'selectedChamberSceneId', 'chamberView', 'wordIndex', 'selectedRoleId', 'readMode', 'operaPieceFilter'];
const LOCATION_KEYS = ['catalogSection', 'screen', 'selectedOperaId', 'selectedSceneId', 'selectedChamberId', 'selectedChamberSceneId', 'chamberView'];

function sameSnapshot(a, b) {
  if (!a || !b) return false;
  return SNAPSHOT_KEYS.every(k => (a[k] ?? null) === (b[k] ?? null));
}

function sameLocation(a, b) {
  if (!a || !b) return false;
  return LOCATION_KEYS.every(k => (a[k] ?? null) === (b[k] ?? null));
}

function isNeutralFilter(snap) {
  if (!snap) return true;
  return (snap.selectedRoleId || 'all') === 'all'
    && (snap.readMode || 'all') === 'all'
    && (snap.operaPieceFilter || 'all') === 'all';
}

function rootSnapshot() {
  return {
    catalogSection: 'opera',
    screen: 'catalog',
    selectedOperaId: state.selectedOperaId || 'gounod-faust',
    selectedSceneId: '',
    selectedChamberId: '',
    selectedChamberSceneId: '',
    chamberView: 'numbers',
    wordIndex: null,
    selectedRoleId: 'all',
    readMode: 'all',
    operaPieceFilter: 'all'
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
  const current = snapshot();

  if (existing && Number.isInteger(existing.id)) {
    currentId = existing.id;
    // Перезавантаження: оновлюємо знімок поточного запису, але не ламаємо стек.
    writeEntry(currentId, current, 'replace');
  } else {
    // Свіжий вхід: робимо root = каталог опер, а відновлений екран кладемо поверх.
    // Тоді back завжди веде до каталогу опер, і лише потім виходить із застосунку.
    const root = rootSnapshot();
    writeEntry(0, root, 'replace');
    currentId = 0;
    if (!sameSnapshot(root, current)) {
      currentId = 1;
      writeEntry(currentId, current, 'push');
    }
  }

  window.addEventListener('popstate', (event) => {
    const nav = event.state && event.state[HISTORY_KEY];
    if (!nav) return; // початковий запис / інший сайт — даємо браузеру вийти з додатка

    // Якщо користувач посередині довгої сторінки, перший back лише догортає вгору.
    // Повертаємо той самий запис у стек, щоб наступний back уже зробив навігацію.
    // Виняток: закриття картки слова — очікувана миттєва дія, не скрол.
    const target = nav.snapshot || null;
    const current = snapshot();
    const closesWordCard = !!(current && current.wordIndex !== null && current.wordIndex !== undefined
      && target && (target.wordIndex === null || target.wordIndex === undefined)
      && sameLocation(current, target));

    if (!isRestoring && !closesWordCard && getScrollTop() > SCROLL_TOP_THRESHOLD) {
      // Браузер уже перейшов на попередній запис (nav). Скасовуємо навігацію:
      // повертаємо поточний запис назад у стек і лише догортаємо вгору.
      writeEntry(currentId, current, 'push');
      smoothScrollToTop();
      return;
    }

    currentId = nav.id;
    if (restoreCallback) {
      isRestoring = true;
      Promise.resolve(restoreCallback(target)).finally(() => { isRestoring = false; });
    }
  });
}

/** mode: 'push' (новий крок), 'replace' (оновлюємо поточний), 'none' (нічого). */
export function recordNavStep(mode) {
  if (isRestoring) return;
  const m = mode || 'push';
  if (m === 'none') return;
  const snap = snapshot();
  const prev = getCurrentSnapshot();
  if (prev && sameSnapshot(prev, snap)) return;

  if (m === 'replace') {
    writeEntry(currentId, snap, 'replace');
    return;
  }
  currentId += 1;
  writeEntry(currentId, snap, 'push');
}

export function recordFilterStep() {
  if (isRestoring) return;
  const snap = snapshot();
  const prev = getCurrentSnapshot();
  if (prev && sameSnapshot(prev, snap)) return;
  // Back має знімати фільтр до нейтрального стану, а не "перемикати" його назад.
  // Тому: перша активація фільтра на цьому місці -> push (новий крок).
  // Подальші зміни фільтра на тому ж місці -> replace (один крок "фільтр увімкнено").
  // Повернення до нейтрального стану -> replace (щоб не додавати зайвий крок).
  if (prev && sameLocation(prev, snap)) {
    // Якщо попередній крок був лише відкритою карткою слова, не залишаємо її "за" фільтром.
    const prevWasWordOnly = prev.wordIndex !== null && prev.wordIndex !== undefined
      && (snap.wordIndex === null || snap.wordIndex === undefined)
      && isNeutralFilter({ ...prev, wordIndex: null });
    if (prevWasWordOnly) {
      if (isNeutralFilter(snap)) { writeEntry(currentId, snap, 'replace'); return; }
      // Замінюємо слово-крок на фільтр-крок (back поверне до сцени без фільтра).
      writeEntry(currentId, snap, 'replace');
      return;
    }
    if (isNeutralFilter(snap)) {
      writeEntry(currentId, snap, 'replace');
      return;
    }
    const mode = isNeutralFilter(prev) ? 'push' : 'replace';
    if (mode === 'push') { currentId += 1; writeEntry(currentId, snap, 'push'); }
    else { writeEntry(currentId, snap, 'replace'); }
    return;
  }
  recordNavStep('push');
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
