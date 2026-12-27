// Both the PNG renderer and the offline browser use this camera and cartoon style.
(function () {
  function create(stage, data) {
    const viewer = window.$3Dmol.createViewer(stage, {
      backgroundColor: '#ffffff', antialias: true, disableFog: true,
    });
    const query = viewer.addModel(atob(data.query), 'pdb');
    const donor = viewer.addModel(atob(data.hit), 'pdb');
    function paint(mode, context) {
      const draw = (model, visible, residues, color) => {
        // Clear the library's default atom and bond representation.
        model.setStyle({}, {});
        if (!visible) return;
        if (context) model.setStyle({}, {cartoon: {color: '#8899aa', opacity: 0.25}});
        model.setStyle({resi: residues}, {cartoon: {color, arrows: true, thickness: 0.35}});
      };
      draw(query, mode !== 'hit', data.queryMatched, '#006ad4');
      draw(donor, mode !== 'query', data.hitMatched, '#e54236');
      viewer.render();
    }
    paint('overlay', true);
    viewer.zoomTo({or: [{model: 0, resi: data.queryMatched}, {model: 1, resi: data.hitMatched}]});
    viewer.zoom(1.25);
    viewer.render();
    const initial = viewer.getView();
    return {viewer, paint, reset() { viewer.setView(initial); viewer.render(); }};
  }
  window.createHitRibbon = create;

  function initialize() {
    for (const section of document.querySelectorAll('.hit-ribbon[data-coordinates]')) {
      const stage = section.querySelector('.hit-ribbon-stage');
      const live = stage.querySelector('.hit-ribbon-live');
      const controls = section.querySelector('.hit-ribbon-controls');
      const mode = controls.querySelector('[data-hit-mode]');
      const context = controls.querySelector('[data-hit-context]');
      let state;
      const fallback = () => {
        stage.dataset.ready = 'false';
        controls.hidden = true;
        state = null;
        live.replaceChildren();
      };
      function activate() {
        if (!stage.offsetWidth || !stage.offsetHeight) return;
        if (state) {
          state.viewer.resize();
          state.viewer.render();
          return;
        }
        try {
          const data = JSON.parse(section.querySelector('[data-hit-structure]').textContent);
          state = create(live, data);
          const gl = state.viewer.getRenderer().context;
          if (!gl || gl.isContextLost()) throw Error('WebGL unavailable');
          gl.canvas.addEventListener('webglcontextlost', fallback, {once: true});
          const paint = () => state.paint(mode.value, context.checked);
          mode.onchange = context.onchange = paint;
          controls.querySelector('[data-hit-reset]').onclick = () => state.reset();
          stage.dataset.ready = 'true';
          controls.hidden = false;
        } catch (_) {
          // Keep the verified static superposition available without WebGL.
          fallback();
        }
      }
      if (window.ResizeObserver) new ResizeObserver(activate).observe(stage);
      else {
        section.closest('details')?.addEventListener('toggle', activate);
        window.addEventListener('resize', activate);
        section.closest('[data-evidence-explorer]').addEventListener('click', () => requestAnimationFrame(activate));
      }
      activate();
    }
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', initialize);
  else initialize();
})();
