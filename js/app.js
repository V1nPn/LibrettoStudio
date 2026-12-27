import { state } from './state.js';
import * as M from './main.js';
import { initNavHistory } from './nav-history.js';

// Apply saved theme as soon as modules are ready (main.js exports applyTheme).
M.applyTheme(state.theme);

// Back завжди означає конкретну дію залежно від того, де користувач зараз.
// Фільтри не знімаємо: вони зберігаються в persistUI() і повертаються разом зі сценою.
function getScrollTop() {
  const reader = document.getElementById('desktop-reader');
  const nodes = [
    reader,
    document.scrollingElement,
    document.documentElement,
    document.body
  ];
  let top = window.scrollY || window.pageYOffset || 0;
  for (const node of nodes) {
    if (node && typeof node.scrollTop === 'number') top = Math.max(top, node.scrollTop || 0);
  }
  return top;
}

function scrollToTop() {
  const opts = { top: 0, behavior: 'smooth' };
  const reader = document.getElementById('desktop-reader');
  if (reader && reader.scrollTop > 0 && typeof reader.scrollTo === 'function') reader.scrollTo(opts);
  const doc = document.scrollingElement;
  if (doc && doc.scrollTop > 0 && typeof doc.scrollTo === 'function') doc.scrollTo(opts);
  if (document.documentElement && document.documentElement.scrollTop > 0 && typeof document.documentElement.scrollTo === 'function') {
    document.documentElement.scrollTo(opts);
  }
  if (document.body && document.body.scrollTop > 0 && typeof document.body.scrollTo === 'function') {
    document.body.scrollTo(opts);
  }
  if ((window.scrollY || window.pageYOffset || 0) > 0) window.scrollTo(opts);
}

async function handleBack() {
  if (state.screen === 'home') return false; // головна — корінь застосунку

  if (state.activeWordFlatIndex !== null) {
    M.clearSelectedWordOptimized({ record: 'none' });
    return true;
  }

  // Режим читання закривається раніше за прокрутку: back = звичайний вигляд.
  if (state.readerMode || document.documentElement.hasAttribute('data-reader') || document.querySelector('.reader-mode')) {
    M.exitReaderMode();
    return true;
  }

  if (getScrollTop() > 80) {
    scrollToTop();
    return true;
  }

  if (state.catalogSection === 'arias') {
    M.openOperaCatalog();
    return true;
  }

  if (state.returnToArias && state.catalogSection === 'opera' && state.screen !== 'catalog') {
    await M.openAriasCatalog();
    return true;
  }

  const chamber = state.catalogSection === 'chamber';
  const localBack = state.returnToLocal;
  const activeScene = chamber ? state.selectedChamberSceneId : state.selectedSceneId;
  const desktop = M.isDesktopViewport();

  if (state.screen !== 'catalog' && activeScene && (desktop || state.screen === 'reader')) {
    if (desktop) {
      // На desktop сцени завжди видно в сайдбарі — одразу до каталогу.
      if (localBack) M.openLocalCatalog();
      else if (chamber) M.openChamberCatalog();
      else M.openOperaCatalog();
    } else if (chamber) {
      await M.openChamberWork(state.selectedChamberId, { fromLocal: localBack });
    } else {
      await M.openOpera(state.selectedOperaId, { fromLocal: localBack });
    }
    return true;
  }

  if (state.screen === 'scenes') {
    if (localBack) M.openLocalCatalog();
    else if (chamber) M.openChamberCatalog();
    else M.openOperaCatalog();
    return true;
  }

  if (state.catalogSection === 'local') {
    M.openOperaCatalog();
    return true;
  }

  if (localBack) {
    M.openLocalCatalog();
    return true;
  }

  if (chamber) {
    M.openOperaCatalog();
    return true;
  }

  // Корінь каталогу опер — далі лише головна сторінка.
  M.openHome();
  M.render();
  window.scrollTo(0, 0);
  return true;
}

initNavHistory(handleBack);

document.addEventListener('visibilitychange', () => {
  if (document.hidden) M.stopPronunciation();
});

window.addEventListener('DOMContentLoaded', async () => {
  await M.loadCatalog();
  await M.loadLocalModules();
  M.loadAudioManifest();
  M.pruneChamberState();

  if (state.returnToLocal) {
    const selectedWork = state.catalogSection === 'chamber'
      ? M.getWorkById(state.selectedChamberId)
      : M.getWorkById(state.selectedOperaId);
    if (!selectedWork || !selectedWork.local) state.returnToLocal = false;
  }

  // Хто залишив застосунок на каталозі опер, потрапляє на головну; читача повертаємо туди, де він зупинився.
  if (state.screen === 'home' || (state.screen === 'catalog' && state.catalogSection === 'opera')) {
    state.screen = 'home';
    M.render();
    return;
  }

  if (state.catalogSection === 'local') {
    state.screen = 'catalog';
    state.searchQuery = '';
    M.render();
    return;
  }

  if (state.catalogSection === 'chamber' && M.getChamberWorks().length === 0 && !state.returnToLocal) {
    state.catalogSection = 'opera';
    state.screen = 'catalog';
  }

  if (state.catalogSection === 'arias') {
    await M.openAriasCatalog();
    return;
  }

  if (state.catalogSection === 'chamber') {
    const work = M.getSelectedChamberWork();
    if (work) {
      state.selectedChamberId = work.id;
      const allSceneIds = M.getWorkSceneIds(work);
      const visible = M.getChamberVisibleNumbers(work);
      if (!allSceneIds.includes(state.selectedChamberSceneId) || (!state.showHidden && !visible.some(scene => scene.id === state.selectedChamberSceneId))) {
        state.selectedChamberSceneId = visible[0] ? visible[0].id : (allSceneIds[0] || '');
      }
      state.currentLoadedAct = null;
      let loadPromise = null;
      if (state.selectedChamberSceneId) {
        loadPromise = M.ensureActLoaded(work, state.selectedChamberSceneId);
        const info = M.getSelectedActLoadInfo(work);
        if (loadPromise && info.status === 'loading') M.render();
      }
      if (loadPromise) state.currentLoadedAct = await loadPromise;
    }
  } else {
    const opera = M.getSelectedOpera();
    if (opera) {
      const allSceneIds = (opera.acts || []).flatMap(a => (a.scenes || []).map(s => s.id));
      if (!allSceneIds.includes(state.selectedSceneId)) {
        state.selectedSceneId = allSceneIds[0] || '';
      }
      state.currentLoadedAct = null;
      const selectedPromise = state.selectedSceneId ? M.ensureActLoaded(opera, state.selectedSceneId) : null;
      const allPromise = state.sceneSort === 'number'
        ? Promise.all((opera.acts || []).map(act => M.ensureActLoaded(opera, ((act.scenes || [])[0] || {}).id || '')))
        : null;
      const selectedInfo = state.selectedSceneId ? M.getSelectedActLoadInfo(opera) : null;
      const anyActLoading = (opera.acts || []).some(act => M.getActLoadInfo(opera, act).status === 'loading');
      if ((selectedPromise && selectedInfo && selectedInfo.status === 'loading') || (allPromise && anyActLoading)) {
        M.render();
      }
      if (selectedPromise) state.currentLoadedAct = await selectedPromise;
      if (allPromise) await allPromise;
    }
  }
  M.render();
});
