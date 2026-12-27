(function () {
  function initialize() {
    const section = document.querySelector('.rd-report');
    if (!section) return;
    const stage = section.querySelector('.rd-viewer');
    if (!stage) return;
    const live = stage.querySelector('.rd-live');
    const preview = stage.querySelector('.rd-preview');
    const placeholder = stage.querySelector('[data-rd-placeholder]');
    const start = section.querySelector('[data-rd-start]');
    const status = section.querySelector('[data-rd-status]');
    const tools = section.querySelector('.rd-tools');
    let state = null;
    let timer = null;
    let attempt = 0;
    // A retry after context loss must keep the controls and the models in sync.
    let mode = 'overlay', showContext = true, scope = 'local';
    function fallback(message) {
      attempt++;
      clearTimeout(timer);
      stage.dataset.ready = 'false';
      stage.dataset.state = preview ? 'preview' : 'unavailable';
      if (placeholder) placeholder.hidden = false;
      tools.hidden = true;
      start.disabled = false;
      start.textContent = 'Retry 3D';
      status.textContent = preview ? 'Structure preview · ' + message : message;
      if (state && state.viewer) {
        try { state.viewer.clear(); } catch (_) {}
      }
      state = null;
      window.reportRibbonViewer = null;
      live.replaceChildren();
    }
    function activate() {
      if (state) { state.focus(); return; }
      const thisAttempt = ++attempt;
      start.disabled = true;
      status.textContent = 'Opening interactive view…';
      stage.dataset.state = 'starting';
      // Keep the static preview or the alignment scores visible throughout startup.
      timer = setTimeout(() => fallback('3D could not start'), 12000);
      setTimeout(() => {
        if (attempt !== thisAttempt) return;
        try {
          if (!window.$3Dmol) throw new Error('3D viewer library unavailable');
          const data = JSON.parse(section.querySelector('[data-rd-structure]').textContent);
          const viewer = window.$3Dmol.createViewer(live, {
            backgroundColor: '#ffffff', antialias: true, disableFog: true,
          });
          const qtext = atob(data.query), htext = atob(data.hit);
          const qmain = viewer.addModel(qtext, 'pdb'), hmain = viewer.addModel(htext, 'pdb');
          const qcontext = viewer.addModel(qtext, 'pdb'), hcontext = viewer.addModel(htext, 'pdb');
          const qsel = {resi: data.queryMatched}, hsel = {resi: data.hitMatched};
          const style = (color, opacity) => ({cartoon: {
            color, opacity, style: 'rectangle', arrows: true, thickness: .35,
          }});
          function paint() {
            [qmain, hmain, qcontext, hcontext].forEach(m => m.setStyle({}, {}));
            if (mode !== 'hit') qmain.setStyle(qsel, style('#006AD4', 1));
            if (mode !== 'query') hmain.setStyle(hsel, style('#E54236', 1));
            if (showContext) {
              if (mode !== 'hit') qcontext.setStyle({not: qsel}, style('#8899AA', .32));
              if (mode !== 'query') hcontext.setStyle({not: hsel}, style('#8899AA', .32));
            }
            viewer.render();
          }
          function focus() {
            if (scope === 'full') viewer.zoomTo({model: mode === 'query' ? [0,2] : mode === 'hit' ? [1,3] : [0,1,2,3]});
            else viewer.zoomTo({or: [{model: 0, resi: data.queryMatched}, {model: 1, resi: data.hitMatched}]});
            viewer.zoom(1.30); viewer.render();
          }
          state = {viewer, models: [qmain,hmain,qcontext,hcontext], data,
            mode: () => mode, context: () => showContext, scope: () => scope, focus};
          paint(); focus();
          const renderer = viewer.getRenderer();
          const canvas = renderer.domElement;
          if (!canvas || !canvas.width || !canvas.height) throw new Error('No structure frame rendered');
          const gl = renderer.context;
          if (!gl || gl.isContextLost()) throw new Error('WebGL context unavailable');
          (gl.canvas || canvas).addEventListener('webglcontextlost', e => {
            e.preventDefault();
            if (attempt === thisAttempt) fallback('3D connection interrupted');
          }, {once: true});
          section.querySelector('[data-rd-mode]').onchange = e => { mode = e.target.value; paint(); };
          section.querySelector('[data-rd-context]').onchange = e => { showContext = e.target.checked; paint(); };
          section.querySelector('[data-rd-scope]').onclick = e => {
            scope = scope === 'local' ? 'full' : 'local';
            e.target.textContent = scope === 'local' ? 'Full context' : 'Local focus'; focus();
          };
          window.reportRibbonViewer = state;
          requestAnimationFrame(() => {
            if (attempt !== thisAttempt) return;
            clearTimeout(timer);
            stage.dataset.ready = 'true'; stage.dataset.state = 'interactive';
            if (placeholder) placeholder.hidden = true;
            tools.hidden = false; start.disabled = false; start.textContent = 'Reset view';
            status.textContent = 'Interactive · drag to rotate';
            viewer.resize(); viewer.render();
          });
        } catch (error) {
          console.info('Interactive structure preview:', String(error));
          fallback('3D unavailable in this browser');
        }
      }, 30);
    }
    start.hidden = false;
    start.addEventListener('click', activate);
    if (window.ResizeObserver) new ResizeObserver(() => {
      if (state) { state.viewer.resize(); state.viewer.render(); }
    }).observe(stage);
    if (preview) stage.dataset.state = 'preview';
    else activate();
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', initialize);
  else initialize();
})();
