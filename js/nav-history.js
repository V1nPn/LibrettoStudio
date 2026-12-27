/**
 * Back-жест як детермінована дія застосунку.
 *
 * Історія браузера використовується лише як «шина» жесту: один кореневий запис
 * і один sentinel поверх нього. Жодних знімків екрана чи лічильників кроків —
 * інтерфейс вирішує, куди саме повертатися, виходячи з поточного стану.
 * Після кожного внутрішнього back sentinel ставиться знову, тож until кореня
 * жест ніколи не виводить із застосунку.
 */
const HISTORY_KEY = 'librettoBack';
let backHandler = null;
let busy = false;

function withMark(method) {
  const prev = (history.state && typeof history.state === 'object') ? history.state : {};
  const entry = { ...prev, [HISTORY_KEY]: { root: method === 'root' } };
  delete entry.librettoNav; // залишок старої реалізації зі знімками
  if (method === 'root') history.replaceState(entry, '', location.href);
  else history.pushState(entry, '', location.href);
}

function isAtRoot() {
  return !!(history.state && history.state[HISTORY_KEY] && history.state[HISTORY_KEY].root);
}

function runBack() {
  if (busy) return;
  busy = true;
  const needsArm = isAtRoot();
  const result = backHandler ? backHandler() : false;

  Promise.resolve(result).then((handled) => {
    if (handled === false) {
      // Досягли каталогу опер — наступний back уже залишає додаток.
      history.back();
      return;
    }
    if (needsArm) withMark('sentinel');
  }).catch(() => {
    if (needsArm) withMark('sentinel');
  }).finally(() => { busy = false; });
}

export function initNavHistory(handler) {
  backHandler = typeof handler === 'function' ? handler : null;
  // Застосунок сам керує прокруткою; інакше браузер відновлює стару позицію на back.
  if ('scrollRestoration' in history) history.scrollRestoration = 'manual';
  if (!history.state || !history.state[HISTORY_KEY]) {
    withMark('root');
    withMark('sentinel');
  } else if (isAtRoot()) {
    // Перезавантаження на кореневому записі: знову ставимо sentinel.
    withMark('sentinel');
  }
  window.addEventListener('popstate', () => {
    if (!history.state || !history.state[HISTORY_KEY]) return; // ми вже поза застосунком
    runBack();
  });
}

/**Back з кнопок усередині застосунку: та сама логіка, без зайвого pushState. */
export function requestBack() {
  runBack();
}
