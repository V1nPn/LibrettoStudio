import { state } from './state.js';
import * as M from './main.js';

// Apply saved theme as soon as modules are ready (main.js exports applyTheme).
M.applyTheme(state.theme);

document.addEventListener('visibilitychange', () => {
  if (document.hidden) M.stopPronunciation();
});

window.addEventListener('DOMContentLoaded', async () => {
  await M.loadCatalog();
  M.loadAudioManifest();
  M.pruneChamberState();

  if (state.catalogSection === 'chamber' && M.getChamberWorks().length === 0) {
    state.catalogSection = 'opera';
    state.screen = 'catalog';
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
      if (state.selectedChamberSceneId) {
        state.currentLoadedAct = await M.ensureActLoaded(work, state.selectedChamberSceneId);
      }
    }
  } else {
    const opera = M.getSelectedOpera();
    if (opera) {
      const allSceneIds = (opera.acts || []).flatMap(a => (a.scenes || []).map(s => s.id));
      if (!allSceneIds.includes(state.selectedSceneId)) {
        state.selectedSceneId = allSceneIds[0] || '';
      }
      if (state.selectedSceneId) {
        state.currentLoadedAct = await M.ensureActLoaded(opera, state.selectedSceneId);
      }
    }
  }
  M.render();
});
