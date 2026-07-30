// Application wiring: state, file loading, rendering, selection, reference
// points, transform computation and DXF/G-code export.
(function () {
  const GCODE_EXTS = ['nc', 'gcode', 'ngc', 'tap', 'cnc', 'din'];

  const state = {
    layers: {
      1: { entities: [], fileName: null, fileExt: null, kind: 'vector', program: null, groupEl: null, visible: true, opacity: 1 },
      // Layer 2 holds a batch of files (items) - one shared transform is
      // applied to all of them. `entities` is the merged, render-ready list
      // (each entity's id made unique and tagged with `_item` so export can
      // regroup it back into its source file).
      2: { items: [], entities: [], groupEl: null, visible: true, opacity: 0.55, transform: null },
    },
    nextLayer2ItemId: 1,
    refPoints: [],
    nextRefId: 1,
    selectedRefId: null,
    selected: null,
    transformResult: null,
    machine: { baud: 115200, statusPoll: null },
    heightmap: {
      sourceLayer: 1,
      outlineShape: null,
      exclusions: [],
      gridParams: { stepX: 5, stepY: 5, lockXY: true, margin: 1.5 },
      plan: null,
      order: [],
      liveSamples: [],
      samples: [],
      scanning: false,
    },
  };

  let viewport = null;
  let isPanning = false, panStart = null, dragged = false;

  function $(id) { return document.getElementById(id); }

  function escapeHtml(s) {
    return String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  }

  function init() {
    state.layers[1].groupEl = $('layer1-group');
    state.layers[2].groupEl = $('layer2-group');
    wireFileInputs();
    wireVisibilityOpacity();
    wireStageInteraction();
    wireRefPointsUI();
    wireTransformUI();
    wireExportUI();
    wireDragDrop();
    wireMachineUI();
    wireHeightmapUI();
    updateEmptyHint();
    renderRefTable();
    updateTransformBadge();
    renderLayer2List();
    updateExportLabel();
  }

  // ---------------- file parsing ----------------
  function parseFileText(fileName, text) {
    const ext = (fileName.split('.').pop() || '').toLowerCase();
    if (ext === 'dxf') return { ext, kind: 'vector', entities: TC.dxf.parse(text), program: null };
    if (ext === 'svg') return { ext, kind: 'vector', entities: TC.svg.parse(text), program: null };
    if (GCODE_EXTS.includes(ext)) {
      const g = TC.gcode.parse(text);
      return { ext, kind: 'gcode', entities: g.entities, program: g.program };
    }
    throw new Error('Поддерживаются файлы .dxf, .svg, а также готовые УП: .' + GCODE_EXTS.join(', .'));
  }

  // ---------------- file loading: layer 1 (single file, replaces) ----------------
  function wireFileInputs() {
    $('file1-btn').addEventListener('click', () => $('file1').click());
    $('file2-btn').addEventListener('click', () => $('file2').click());
    $('file1').addEventListener('change', e => {
      const file = e.target.files[0];
      e.target.value = ''; // clears the browser's memory of the selection, so
      // picking the *same* file again still fires 'change' and reloads it.
      if (file) loadFileIntoLayer1(file);
    });
    $('file2').addEventListener('change', e => {
      const files = Array.from(e.target.files || []);
      e.target.value = '';
      if (files.length) addFilesToLayer2(files);
    });
  }

  function loadFileIntoLayer1(file) {
    const reader = new FileReader();
    reader.onload = () => {
      try {
        const parsed = parseFileText(file.name, reader.result);
        const st = state.layers[1];
        st.entities = parsed.entities;
        st.fileName = file.name;
        st.fileExt = parsed.ext;
        st.kind = parsed.kind;
        st.program = parsed.program;
        $('file1-name').textContent = file.name + (parsed.kind === 'gcode' ? ' (УП)' : '') + (parsed.entities.length ? '' : ' (объекты не найдены)');
        $('count1').textContent = parsed.entities.length + ' объектов';

        renderLayer(1);
        clearSelection();
        updateEmptyHint();
        updateTransformBadge();
        zoomToFitAll();
      } catch (err) {
        alert('Ошибка чтения файла «' + file.name + '»: ' + err.message);
      }
    };
    reader.onerror = () => alert('Не удалось прочитать файл ' + file.name);
    reader.readAsText(file);
  }

  // ---------------- file loading: layer 2 (batch, appends / updates by name) ----------------
  function addFilesToLayer2(files) {
    let remaining = files.length;
    if (!remaining) return;
    files.forEach(file => {
      const reader = new FileReader();
      const done = () => { remaining--; if (remaining === 0) finishLayer2Batch(); };
      reader.onload = () => {
        try {
          const parsed = parseFileText(file.name, reader.result);
          upsertLayer2Item(file.name, parsed);
        } catch (err) {
          alert('Ошибка чтения файла «' + file.name + '»: ' + err.message);
        }
        done();
      };
      reader.onerror = () => { alert('Не удалось прочитать файл ' + file.name); done(); };
      reader.readAsText(file);
    });
  }

  // Re-selecting a file with a name already in the batch updates it in place
  // (re-parses fresh content) instead of adding a duplicate entry.
  function upsertLayer2Item(fileName, parsed) {
    const st = state.layers[2];
    let item = st.items.find(it => it.fileName === fileName);
    if (!item) {
      item = { itemId: state.nextLayer2ItemId++, fileName };
      st.items.push(item);
    }
    item.fileExt = parsed.ext;
    item.kind = parsed.kind;
    item.entities = parsed.entities;
    item.program = parsed.program;
  }

  function finishLayer2Batch() {
    rebuildLayer2Entities();
    renderLayer2List();
    renderLayer(2);
    clearSelection();
    updateEmptyHint();
    updateTransformBadge();
    updateExportLabel();
    $('btn-export').disabled = state.layers[2].items.length === 0;

    if (state.layers[2].entities.length && state.layers[1].opacity === 1) {
      state.layers[1].opacity = 0.4;
      $('opacity1').value = '0.4';
      applyLayerVisualState(1);
    }
    zoomToFitAll();
  }

  // Flattens all layer-2 items' entities into one render-ready list with
  // globally unique ids, each tagged with the source item for export grouping.
  // Note: this does NOT touch state.layers[2].transform - adding/removing
  // files from the batch keeps an already-computed registration intact.
  function rebuildLayer2Entities() {
    const st = state.layers[2];
    let nextId = 1;
    const merged = [];
    for (const item of st.items) {
      for (const e of item.entities) merged.push({ ...e, id: nextId++, _item: item.itemId });
    }
    st.entities = merged;
  }

  function removeLayer2Item(itemId) {
    const st = state.layers[2];
    st.items = st.items.filter(it => it.itemId !== itemId);
    rebuildLayer2Entities();
    renderLayer2List();
    renderLayer(2);
    clearSelection();
    updateEmptyHint();
    updateExportLabel();
    $('btn-export').disabled = st.items.length === 0;
    zoomToFitAll();
  }

  function renderLayer2List() {
    const box = $('file2-list');
    const st = state.layers[2];
    if (!st.items.length) {
      box.innerHTML = '<div class="file-name">Файлы не выбраны</div>';
      $('count2').textContent = '0 объектов';
      return;
    }
    box.innerHTML = '';
    let totalEntities = 0;
    st.items.forEach(item => {
      totalEntities += item.entities.length;
      const row = document.createElement('div');
      row.className = 'file-list-row';
      row.innerHTML =
        `<span class="file-list-name" title="${escapeHtml(item.fileName)}">${escapeHtml(item.fileName)}</span>` +
        `<span class="badge">${item.kind === 'gcode' ? 'УП' : item.fileExt.toUpperCase()}</span>` +
        `<button type="button" class="rm-btn" title="Убрать файл">✕</button>`;
      row.querySelector('.rm-btn').addEventListener('click', () => removeLayer2Item(item.itemId));
      box.appendChild(row);
    });
    $('count2').textContent = totalEntities + ' объектов, файлов: ' + st.items.length;
  }

  // ---------------- rendering ----------------
  function renderLayer(layerNum) {
    const st = state.layers[layerNum];
    st.groupEl.innerHTML = '';
    for (const e of st.entities) st.groupEl.appendChild(TC.render.buildEntityGroup(e));
    applyLayerVisualState(layerNum);
  }

  // Both layers preview the same computed transform. The board itself sits on
  // the table rotated/offset (that's what the ref points measured) - showing
  // layer 1 "as drawn" while only layer 2 flies off to match is what actually
  // looked wrong, since in reality layer 1's own features are sitting at that
  // same rotated/offset location too. Moving both together keeps their
  // relative overlay identical to the untransformed view (as expected - a
  // rigid transform of the whole scene) while placing the whole pair in real
  // machine coordinates instead of leaving layer 1 pinned to file coordinates.
  function applyLayerVisualState(layerNum) {
    const st = state.layers[layerNum];
    st.groupEl.style.display = st.visible ? '' : 'none';
    st.groupEl.style.opacity = String(st.opacity);
    const t = state.layers[2].transform;
    st.groupEl.setAttribute('transform', t ? affineToSvgTransform(t) : '');
  }

  function affineToSvgTransform(t) {
    return `matrix(${t.a} ${t.c} ${t.b} ${t.d} ${t.tx} ${t.ty})`;
  }

  function wireVisibilityOpacity() {
    $('visible1').addEventListener('change', e => { state.layers[1].visible = e.target.checked; applyLayerVisualState(1); });
    $('visible2').addEventListener('change', e => { state.layers[2].visible = e.target.checked; applyLayerVisualState(2); });
    $('opacity1').addEventListener('input', e => { state.layers[1].opacity = parseFloat(e.target.value); applyLayerVisualState(1); });
    $('opacity2').addEventListener('input', e => { state.layers[2].opacity = parseFloat(e.target.value); applyLayerVisualState(2); });
  }

  // ---------------- viewport: pan / zoom / click ----------------
  function wireStageInteraction() {
    const stage = $('stage');
    const world = $('world');
    viewport = TC.render.createViewport(stage, world);

    stage.addEventListener('mousedown', e => {
      if (e.button !== 0) return;
      isPanning = true; dragged = false;
      panStart = { x: e.clientX, y: e.clientY };
      stage.classList.add('panning');
    });
    window.addEventListener('mousemove', e => {
      if (isPanning) {
        const dx = e.clientX - panStart.x, dy = e.clientY - panStart.y;
        if (Math.abs(dx) > 2 || Math.abs(dy) > 2) dragged = true;
        if (dragged) { viewport.pan(dx, dy); panStart = { x: e.clientX, y: e.clientY }; }
      }
      const local = viewport.getLocalPoint(e);
      const w = viewport.screenToWorld(local.sx, local.sy);
      $('status-coords').textContent = `X: ${w.x.toFixed(3)}   Y: ${w.y.toFixed(3)}`;
    });
    window.addEventListener('mouseup', () => { isPanning = false; stage.classList.remove('panning'); });

    stage.addEventListener('wheel', e => {
      e.preventDefault();
      const local = viewport.getLocalPoint(e);
      const factor = e.deltaY < 0 ? 1.15 : 1 / 1.15;
      viewport.zoomAt(local.sx, local.sy, factor);
      updateZoomStatus();
    }, { passive: false });

    stage.addEventListener('click', e => {
      if (dragged) { dragged = false; return; }
      const target = e.target.closest('.tc-entity');
      if (!target) { clearSelection(); return; }
      const layerGroup = target.closest('.tc-layer');
      const fileLayer = parseInt(layerGroup.dataset.fileLayer, 10);
      const entityId = parseInt(target.dataset.entityId, 10);
      selectEntity(fileLayer, entityId);
    });

    $('btn-zoom-fit').addEventListener('click', zoomToFitAll);
    $('btn-zoom-in').addEventListener('click', () => zoomAtCenter(1.3));
    $('btn-zoom-out').addEventListener('click', () => zoomAtCenter(1 / 1.3));
    window.addEventListener('resize', updateZoomStatus);
  }

  function zoomAtCenter(factor) {
    const rect = $('stage').getBoundingClientRect();
    viewport.zoomAt(rect.width / 2, rect.height / 2, factor);
    updateZoomStatus();
  }

  function zoomToFitAll() {
    const rect = $('stage').getBoundingClientRect();
    const boxes = [];
    for (const ln of [1, 2]) for (const e of state.layers[ln].entities) boxes.push(TC.render.entityBBox(e));
    const bbox = TC.render.unionBBox(boxes);
    viewport.fit(bbox, rect.width || 800, rect.height || 600);
    updateZoomStatus();
  }

  function updateZoomStatus() {
    $('status-zoom').textContent = 'Масштаб: ' + viewport.zoom.toFixed(3) + 'x';
  }

  // ---------------- selection ----------------
  function selectEntity(fileLayer, entityId) {
    const entity = state.layers[fileLayer].entities.find(e => e.id === entityId);
    if (!entity) return;
    const center = TC.render.computeEntityCenter(entity);
    if (!center) return;
    state.selected = { fileLayer, entityId, entity, center };
    highlightSelection();
    renderSelectionInfo();
  }

  function clearSelection() {
    state.selected = null;
    highlightSelection();
    renderSelectionInfo();
  }

  function highlightSelection() {
    document.querySelectorAll('.tc-entity.selected').forEach(el => el.classList.remove('selected'));
    const markers = $('markers-group');
    markers.querySelectorAll('.tc-marker.selection').forEach(m => m.remove());
    if (!state.selected) return;
    const st = state.layers[state.selected.fileLayer];
    const g = st.groupEl.querySelector(`.tc-entity[data-entity-id="${state.selected.entityId}"]`);
    if (g) g.classList.add('selected');
    markers.appendChild(TC.render.createMarker(state.selected.center.x, state.selected.center.y, 'selection'));
  }

  function renderSelectionInfo() {
    const infoEl = $('selection-info');
    const btn = $('btn-add-ref');
    if (!state.selected) {
      infoEl.textContent = 'Кликните по замкнутой фигуре (окружность, дуга, контур) на чертеже — программа вычислит её центр.';
      btn.disabled = true;
      updateHeightmapSelectionButtons();
      return;
    }
    const { fileLayer, entity, center } = state.selected;
    let html = `<div><span class="k">Слой:</span> ${fileLayer} &nbsp; <span class="k">Тип:</span> ${entity.type}</div>`;
    html += `<div style="margin-top:4px;"><span class="k">${center.label}</span></div>`;
    html += `<div>X = ${center.x.toFixed(4)}</div><div>Y = ${center.y.toFixed(4)}</div>`;
    if (center.radius != null) html += `<div><span class="k">R =</span> ${center.radius.toFixed(4)}</div>`;
    infoEl.innerHTML = html;
    btn.disabled = false;
    updateHeightmapSelectionButtons();
  }

  // ---------------- reference points ----------------
  function wireRefPointsUI() {
    $('btn-add-ref').addEventListener('click', () => {
      if (!state.selected) return;
      addRefPoint({ nomX: state.selected.center.x, nomY: state.selected.center.y });
    });
    $('btn-add-manual').addEventListener('click', () => addRefPoint({}));
  }

  function addRefPoint(partial) {
    state.refPoints.push({
      id: state.nextRefId++,
      nomX: partial.nomX == null ? null : partial.nomX,
      nomY: partial.nomY == null ? null : partial.nomY,
      measX: null, measY: null,
    });
    renderRefTable();
    renderNominalMarkers();
  }

  function removeRefPoint(id) {
    state.refPoints = state.refPoints.filter(p => p.id !== id);
    if (state.selectedRefId === id) state.selectedRefId = null;
    renderRefTable();
    renderNominalMarkers();
    updateOffsetButtonState();
  }

  function selectRefPoint(id) {
    state.selectedRefId = id;
    document.querySelectorAll('#ref-tbody tr').forEach(tr => {
      tr.classList.toggle('row-selected', Number(tr.dataset.refId) === id);
    });
    renderRefHighlight();
    updateOffsetButtonState();
  }

  function renderRefTable() {
    const tbody = $('ref-tbody');
    tbody.innerHTML = '';
    state.refPoints.forEach((rp, idx) => {
      const tr = document.createElement('tr');
      tr.dataset.refId = rp.id;
      if (rp.id === state.selectedRefId) tr.classList.add('row-selected');
      const cell = (field, val) => `<td><input type="number" step="any" data-field="${field}" value="${val == null ? '' : val}"></td>`;
      tr.innerHTML = `<td>${idx + 1}</td>` + cell('nomX', rp.nomX) + cell('nomY', rp.nomY) + cell('measX', rp.measX) + cell('measY', rp.measY) +
        `<td><button class="rm-btn" title="Удалить точку">✕</button></td>`;
      tr.querySelectorAll('input').forEach(inp => {
        inp.addEventListener('input', () => {
          const v = inp.value === '' ? null : parseFloat(inp.value);
          rp[inp.dataset.field] = Number.isNaN(v) ? null : v;
          if (inp.dataset.field === 'nomX' || inp.dataset.field === 'nomY') renderNominalMarkers();
          if (rp.id === state.selectedRefId) updateOffsetButtonState();
        });
      });
      tr.querySelector('.rm-btn').addEventListener('click', e => { e.stopPropagation(); removeRefPoint(rp.id); });
      tr.addEventListener('click', e => {
        if (e.target.closest('.rm-btn')) return;
        selectRefPoint(rp.id);
      });
      tbody.appendChild(tr);
    });
    const hint = $('ref-count-hint');
    const n = state.refPoints.length;
    hint.innerHTML = n < 3
      ? `<span style="color:var(--danger)">Добавлено ${n} из минимум 3 точек.</span>`
      : `Точек: ${n}. Готово к расчёту.`;
  }

  function renderNominalMarkers() {
    const markers = $('markers-group');
    markers.querySelectorAll('.tc-marker.nominal').forEach(m => m.remove());
    state.refPoints.forEach((rp, idx) => {
      if (rp.nomX == null || rp.nomY == null) return;
      markers.appendChild(TC.render.createMarker(rp.nomX, rp.nomY, 'nominal', idx + 1));
    });
    renderRefHighlight();
  }

  function renderRefHighlight() {
    const markers = $('markers-group');
    markers.querySelectorAll('.tc-marker.ref-point').forEach(m => m.remove());
    const rp = state.refPoints.find(p => p.id === state.selectedRefId);
    if (rp && rp.nomX != null && rp.nomY != null) {
      markers.appendChild(TC.render.createHighlightRing(rp.nomX, rp.nomY));
    }
  }

  // ---------------- transform ----------------
  function wireTransformUI() {
    $('btn-compute').addEventListener('click', computeTransform);
    $('btn-reset-transform').addEventListener('click', resetTransform);
    $('btn-offset-only').addEventListener('click', computeOffsetOnly);
  }

  function computeTransform() {
    const pts = state.refPoints
      .filter(p => p.nomX != null && p.nomY != null && p.measX != null && p.measY != null)
      .map(p => ({ nx: p.nomX, ny: p.nomY, mx: p.measX, my: p.measY }));
    const resultEl = $('transform-result');
    if (pts.length < 3) {
      resultEl.innerHTML = `<div class="hint error">Нужно минимум 3 точки с заполненными ном. и факт. координатами.</div>`;
      return;
    }
    let fit;
    try {
      fit = TC.geo.fitAffine(pts);
    } catch (err) {
      resultEl.innerHTML = `<div class="hint error">${err.message}</div>`;
      return;
    }
    applyFit(fit);
  }

  // Pure X/Y offset from the single ref point currently selected in the
  // table (click a row to select) - no rotation/scale/shear, just translation.
  function computeOffsetOnly() {
    const rp = state.refPoints.find(p => p.id === state.selectedRefId);
    const resultEl = $('transform-result');
    if (!rp || rp.nomX == null || rp.nomY == null || rp.measX == null || rp.measY == null) {
      resultEl.innerHTML = `<div class="hint error">Выберите (кликом по строке) точку с заполненными ном. и факт. координатами.</div>`;
      return;
    }
    const t = { a: 1, b: 0, c: 0, d: 1, tx: rp.measX - rp.nomX, ty: rp.measY - rp.nomY };
    const fit = {
      t, mode: 'offset',
      residuals: [{ index: 0, dx: 0, dy: 0, dist: 0 }],
      rms: 0,
    };
    applyFit(fit);
  }

  function applyFit(fit) {
    state.transformResult = fit;
    state.layers[2].transform = fit.t;
    applyLayerVisualState(1);
    applyLayerVisualState(2);
    renderTransformResult(fit);
    updateTransformBadge();
    $('btn-export').disabled = state.layers[2].items.length === 0;
    updateScanButtons();
    if (state.heightmap.sourceLayer === 2) renderHeightmapOverlay();
  }

  function updateOffsetButtonState() {
    const rp = state.refPoints.find(p => p.id === state.selectedRefId);
    $('btn-offset-only').disabled = !(rp && rp.nomX != null && rp.nomY != null && rp.measX != null && rp.measY != null);
  }

  function renderTransformResult(fit) {
    const dec = TC.geo.decompose(fit.t);
    const resultEl = $('transform-result');
    let html = fit.mode === 'offset' ? `<div class="hint">Простое смещение по одной точке (поворот/масштаб не применяются).</div>` : '';
    html += `<div class="matrix-display">x' = ${fit.t.a.toFixed(6)}·x + ${fit.t.b.toFixed(6)}·y + ${fit.t.tx.toFixed(4)}\ny' = ${fit.t.c.toFixed(6)}·x + ${fit.t.d.toFixed(6)}·y + ${fit.t.ty.toFixed(4)}</div>`;
    html += `<div class="hint" style="margin-top:6px;">`;
    html += `Смещение: (${dec.translation.x.toFixed(4)}, ${dec.translation.y.toFixed(4)})<br>`;
    html += `Поворот: ${dec.rotationDeg.toFixed(3)}°<br>`;
    html += dec.isSimilarity
      ? `Масштаб: ${dec.scaleMajor.toFixed(5)} (одинаковый по осям, без сдвига)<br>`
      : `Растяжение: ${dec.scaleMajor.toFixed(5)} / ${dec.scaleMinor.toFixed(5)} по осям под ${dec.majorAxisAngleDeg.toFixed(2)}° ` +
        `(неравномерное — обнаружен сдвиг из-за кривизны станка/перекоса закрепления)<br>`;
    if (dec.isReflection) html += `<span style="color:var(--accent2)">Обнаружено зеркальное отражение — это ожидаемо при перевороте платы; если оно не задумано, проверьте порядок/сторону точек.</span><br>`;
    html += `СКО невязки (качество совпадения): ${fit.rms.toFixed(5)}`;
    html += `</div>`;
    html += `<table style="margin-top:6px;"><thead><tr><th>#</th><th>Δx</th><th>Δy</th><th>Δ</th></tr></thead><tbody>`;
    fit.residuals.forEach(r => {
      html += `<tr><td>${r.index + 1}</td><td>${r.dx.toFixed(4)}</td><td>${r.dy.toFixed(4)}</td><td>${r.dist.toFixed(4)}</td></tr>`;
    });
    html += `</tbody></table>`;
    resultEl.innerHTML = html;
  }

  function resetTransform() {
    state.transformResult = null;
    state.layers[2].transform = null;
    applyLayerVisualState(1);
    applyLayerVisualState(2);
    $('transform-result').innerHTML = '';
    updateTransformBadge();
    updateScanButtons();
    if (state.heightmap.sourceLayer === 2) renderHeightmapOverlay();
  }

  function updateTransformBadge() {
    const badge = $('transform-badge');
    if (state.layers[2].transform) {
      badge.textContent = 'преобразование применено';
      badge.classList.add('ok');
    } else {
      badge.textContent = 'преобразование не рассчитано';
      badge.classList.remove('ok');
    }
  }

  // ---------------- export ----------------
  function updateExportLabel() {
    const st = state.layers[2];
    const btn = $('btn-export');
    const hint = $('export-hint');
    const n = st.items.length;
    if (n > 1) {
      btn.textContent = `Скачать преобразованные файлы (${n})`;
      hint.textContent = 'Каждый файл слоя 2 экспортируется отдельно (в своём исходном формате — DXF или УП) с одним и тем же ' +
        'применённым преобразованием. Браузер может спросить разрешения на скачивание нескольких файлов подряд.';
    } else if (n === 1 && st.items[0].kind === 'gcode') {
      btn.textContent = 'Скачать преобразованную УП (слой 2)';
      hint.textContent = 'Экспортируется исходный G-code слоя 2 с применённым преобразованием к координатам X/Y всех перемещений, дуг (G2/G3) и циклов сверления — остальные команды (F, S, M, Z, комментарии) не изменяются.';
    } else {
      btn.textContent = 'Скачать преобразованный DXF (слой 2)';
      hint.textContent = 'Экспортируются геометрические объекты слоя 2 с применённым преобразованием (или в исходном виде, если преобразование ещё не рассчитано).';
    }
  }

  function wireExportUI() {
    $('btn-export').addEventListener('click', () => {
      const st = state.layers[2];
      if (!st.items.length) return;
      const t = st.transform;
      st.items.forEach((item, idx) => {
        const run = () => downloadLayer2Item(item, t);
        if (idx === 0) run(); else setTimeout(run, idx * 300);
      });
    });
  }

  function downloadLayer2Item(item, t) {
    const baseName = (item.fileName || 'layer2').replace(/\.[^.]+$/, '');
    if (item.kind === 'gcode') {
      const hm = getHeightmapForExport();
      const text = TC.gcodeWriter.generate(item.program, t, hm);
      TC.gcodeWriter.download(text, baseName + '_transformed.' + (item.fileExt || 'nc'));
    } else {
      const itemEntities = state.layers[2].entities.filter(e => e._item === item.itemId);
      const outEntities = t ? itemEntities.map(e => TC.geo.transformEntity(t, e)) : itemEntities;
      TC.dxfWriter.download(outEntities, baseName + '_transformed.dxf');
    }
  }

  // ---------------- drag & drop ----------------
  function wireDragDrop() {
    const stage = $('stage');
    ['dragover', 'dragenter'].forEach(evt => stage.addEventListener(evt, e => { e.preventDefault(); stage.classList.add('dragover'); }));
    ['dragleave', 'drop'].forEach(evt => stage.addEventListener(evt, () => stage.classList.remove('dragover')));
    stage.addEventListener('drop', e => {
      e.preventDefault();
      const files = Array.from(e.dataTransfer.files || []);
      if (!files.length) return;
      if (state.layers[1].entities.length === 0) {
        loadFileIntoLayer1(files.shift());
      }
      if (files.length) addFilesToLayer2(files);
    });
  }

  function updateEmptyHint() {
    $('empty-hint').style.display = (state.layers[1].entities.length || state.layers[2].entities.length) ? 'none' : 'flex';
  }

  // ---------------- machine (COM / Web Serial) ----------------
  function appendConsoleLine(text, isError) {
    const box = $('machine-console');
    const line = document.createElement('div');
    line.className = 'console-line' + (isError ? ' error' : '');
    line.textContent = text;
    box.appendChild(line);
    while (box.childNodes.length > 500) box.removeChild(box.firstChild);
    box.scrollTop = box.scrollHeight;
  }

  function setMachineConnectedUI(connected) {
    $('btn-machine-connect').disabled = connected;
    $('machine-baud').disabled = connected;
    $('btn-machine-disconnect').disabled = !connected;
    $('btn-machine-stop').disabled = !connected;
    $('btn-machine-send').disabled = !connected;
    $('machine-cmd').disabled = !connected;
    document.querySelectorAll('.jog-btn').forEach(b => b.disabled = !connected);
    const badge = $('machine-status');
    badge.textContent = connected ? 'подключено' : 'не подключено';
    badge.classList.toggle('ok', connected);
    updateScanButtons();
  }

  function wireMachineUI() {
    if (!TC.serial.isSupported()) {
      $('machine-unsupported').style.display = '';
      $('btn-machine-connect').disabled = true;
      return;
    }

    TC.serial.on('line', line => appendConsoleLine(line));
    TC.serial.on('error', msg => appendConsoleLine('! ' + msg, true));
    TC.serial.on('status', st => {
      const badge = $('machine-status');
      const pos = st.WPos || st.MPos;
      badge.textContent = st.state + (pos ? ` X${pos.x.toFixed(3)} Y${pos.y.toFixed(3)} Z${pos.z.toFixed(3)}` : '');
      badge.classList.toggle('warn', /alarm/i.test(st.state));
    });
    TC.serial.on('connect', () => {
      setMachineConnectedUI(true);
      appendConsoleLine('--- подключено ---');
      state.machine.statusPoll = setInterval(() => TC.serial.requestStatus(), 400);
    });
    TC.serial.on('disconnect', () => {
      setMachineConnectedUI(false);
      appendConsoleLine('--- отключено ---');
      if (state.machine.statusPoll) { clearInterval(state.machine.statusPoll); state.machine.statusPoll = null; }
    });

    $('btn-machine-connect').addEventListener('click', async () => {
      try {
        await TC.serial.connect(parseInt($('machine-baud').value, 10));
      } catch (err) {
        appendConsoleLine('! ' + err.message, true);
      }
    });
    $('btn-machine-disconnect').addEventListener('click', () => TC.serial.disconnect());
    $('btn-machine-stop').addEventListener('click', () => {
      TC.serial.cancelPending('Остановлено кнопкой СТОП');
      TC.serial.softReset();
      appendConsoleLine('--- STOP (soft-reset) ---');
    });

    document.querySelectorAll('.jog-btn').forEach(btn => {
      btn.addEventListener('click', () => {
        const axis = btn.dataset.axis;
        const dir = parseFloat(btn.dataset.dir);
        const step = parseFloat($('jog-step').value);
        TC.serial.jog({ [axis]: dir * step }, 500).catch(err => appendConsoleLine('! ' + err.message, true));
      });
    });

    function sendManualCmd() {
      const inp = $('machine-cmd');
      const cmd = inp.value.trim();
      if (!cmd) return;
      inp.value = '';
      appendConsoleLine('> ' + cmd);
      TC.serial.send(cmd).catch(err => appendConsoleLine('! ' + err.message, true));
    }
    $('btn-machine-send').addEventListener('click', sendManualCmd);
    $('machine-cmd').addEventListener('keydown', e => { if (e.key === 'Enter') sendManualCmd(); });
  }

  // ---------------- height map ----------------
  function getSourceEntities() {
    return state.layers[state.heightmap.sourceLayer].entities;
  }

  function getSourceTransform() {
    return state.heightmap.sourceLayer === 2 ? state.layers[2].transform : null;
  }

  // Maps a heightmap shape (in nominal/source-layer coordinates) into
  // real/world coordinates for display, reusing the exact same transform
  // math already used for entities (a circle becomes an ellipse under a
  // sheared/non-uniform transform - approximated as a sampled polygon here
  // since it's only used for an on-canvas highlight, not for milling).
  function transformShapeForDisplay(shape, t) {
    if (!t) return shape.kind === 'circle' ? shape : { kind: 'polygon', points: shape.points };
    if (shape.kind === 'circle') {
      const res = TC.geo.transformCircle(t, shape.cx, shape.cy, shape.r);
      if (res.type === 'circle') return { kind: 'circle', cx: res.cx, cy: res.cy, r: res.r };
      const pts = [];
      const n = 48;
      for (let i = 0; i < n; i++) pts.push(TC.geo.ellipsePoint(res.cx, res.cy, res.majorX, res.majorY, res.ratio, (i / n) * Math.PI * 2));
      return { kind: 'polygon', points: pts };
    }
    return { kind: 'polygon', points: shape.points.map(p => TC.geo.transformPoint(t, p.x, p.y)) };
  }

  function updateHeightmapSelectionButtons() {
    const sel = state.selected;
    const eligible = !!(sel && sel.fileLayer === state.heightmap.sourceLayer && TC.heightmap.shapeFromEntity(sel.entity));
    $('btn-hm-mark-outline').disabled = !eligible;
    $('btn-hm-add-exclusion').disabled = !eligible;
  }

  function resetHeightmapPlan() {
    state.heightmap.plan = null;
    state.heightmap.order = [];
    state.heightmap.liveSamples = [];
    state.heightmap.samples = [];
    $('btn-hm-scan').disabled = true;
    $('btn-hm-download-map').disabled = true;
    $('hm-grid-info').textContent = '';
    $('hm-first-point-info').textContent = 'Перед стартом подведите щуп джогом точно над первой точкой сетки на небольшой безопасной высоте.';
    $('hm-progress').textContent = '';
    renderHeightmapOverlay();
  }

  function updateOutlineInfo() {
    const el = $('hm-outline-info');
    const s = state.heightmap.outlineShape;
    el.textContent = s
      ? `Контур: ${s.kind === 'circle' ? 'окружность' : 'полилиния'} (id ${s.entityId}), площадь ${s.area.toFixed(2)}`
      : 'Контур не определён.';
  }

  function renderExclusionList() {
    const box = $('hm-exclusion-list');
    const list = state.heightmap.exclusions;
    if (!list.length) { box.innerHTML = '<div class="file-name">Исключений нет</div>'; return; }
    box.innerHTML = '';
    list.forEach(shape => {
      const row = document.createElement('div');
      row.className = 'file-list-row';
      row.innerHTML =
        `<span class="file-list-name">${shape.kind === 'circle' ? 'окружность' : 'полилиния'} (id ${shape.entityId})</span>` +
        `<button type="button" class="rm-btn" title="Убрать">✕</button>`;
      row.querySelector('.rm-btn').addEventListener('click', () => {
        state.heightmap.exclusions = state.heightmap.exclusions.filter(s => s.entityId !== shape.entityId);
        renderExclusionList();
      });
      box.appendChild(row);
    });
  }

  function renderHeightmapOverlay() {
    const group = $('heightmap-group');
    group.innerHTML = '';
    const st = state.heightmap;
    const t = getSourceTransform();

    if (st.outlineShape) group.appendChild(TC.render.createShapeHighlight(transformShapeForDisplay(st.outlineShape, t), 'outline'));
    st.exclusions.forEach(h => group.appendChild(TC.render.createShapeHighlight(transformShapeForDisplay(h, t), 'hole')));

    if (!st.plan) return;
    const liveSamples = st.liveSamples;
    let zmin = Infinity, zmax = -Infinity;
    liveSamples.forEach(s => { zmin = Math.min(zmin, s.rawZ); zmax = Math.max(zmax, s.rawZ); });
    const findSample = (x, y) => liveSamples.find(s => Math.abs(s.nomX - x) < 1e-6 && Math.abs(s.nomY - y) < 1e-6);

    for (const col of st.plan.grid) {
      for (const pt of col) {
        const real = t ? TC.geo.transformPoint(t, pt.x, pt.y) : { x: pt.x, y: pt.y };
        if (!pt.included) { group.appendChild(TC.render.createHeightmapPoint(real.x, real.y, 'excluded')); continue; }
        const s = findSample(pt.x, pt.y);
        if (s) {
          const norm = zmax > zmin ? (s.rawZ - zmin) / (zmax - zmin) : 0.5;
          group.appendChild(TC.render.createHeightmapPoint(real.x, real.y, 'measured', norm));
        } else {
          group.appendChild(TC.render.createHeightmapPoint(real.x, real.y, 'pending'));
        }
      }
    }
  }

  function updateScanButtons() {
    const st = state.heightmap;
    const ready = TC.serial.connected && st.order.length > 0 && !st.scanning &&
      (st.sourceLayer !== 2 || !!state.layers[2].transform);
    $('btn-hm-scan').disabled = !ready;
    $('btn-hm-abort').disabled = !st.scanning;
  }

  function readScanParams() {
    return {
      firstDescent: parseFloat($('hm-first-descent').value) || 3,
      hopHeight: parseFloat($('hm-hop-height').value) || 0.3,
      probeFeed: parseFloat($('hm-probe-feed').value) || 60,
      doubleTouch: $('hm-double-touch').checked,
    };
  }

  function getHeightmapForExport() {
    const st = state.heightmap;
    if (!$('hm-apply-export').checked || !st.samples.length) return null;
    return {
      interpolate: TC.heightmap.makeInterpolator(st.samples),
      maxSegmentLength: st.plan ? Math.min(st.plan.actualStepX, st.plan.actualStepY) : 5,
    };
  }

  async function startHeightmapScan() {
    const st = state.heightmap;
    if (!TC.serial.connected) { alert('Сначала подключитесь к станку.'); return; }
    if (!st.order.length) { alert('Сначала постройте сетку.'); return; }
    const transform = getSourceTransform();
    if (st.sourceLayer === 2 && !transform) { alert('Сначала рассчитайте преобразование слоя 2.'); return; }

    st.scanning = true;
    st.liveSamples = [];
    st.samples = [];
    updateScanButtons();
    const params = readScanParams();
    try {
      const samples = await TC.heightmap.runScan(TC.serial, st.order, transform, params, {
        onProgress(done, total, sample) {
          $('hm-progress').textContent = `Точка ${done}/${total}`;
          st.liveSamples.push(sample);
          renderHeightmapOverlay();
        },
      });
      st.samples = samples;
      $('hm-progress').textContent = `Готово: измерено ${samples.length} точек`;
      $('btn-hm-download-map').disabled = false;
    } catch (err) {
      $('hm-progress').textContent = 'Остановлено: ' + err.message;
    } finally {
      st.scanning = false;
      updateScanButtons();
    }
  }

  function wireHeightmapUI() {
    const st = state.heightmap;

    $('hm-source-layer').addEventListener('change', e => {
      st.sourceLayer = parseInt(e.target.value, 10);
      st.outlineShape = null;
      st.exclusions = [];
      updateOutlineInfo();
      renderExclusionList();
      resetHeightmapPlan();
      updateHeightmapSelectionButtons();
    });

    $('btn-hm-detect-outline').addEventListener('click', () => {
      const shape = TC.heightmap.autoDetectOutline(getSourceEntities());
      if (!shape) { alert('Не найдено ни одной замкнутой фигуры (окружность/замкнутая полилиния) на этом слое.'); return; }
      st.outlineShape = shape;
      updateOutlineInfo();
      resetHeightmapPlan();
    });

    $('btn-hm-mark-outline').addEventListener('click', () => {
      if (!state.selected) return;
      const shape = TC.heightmap.shapeFromEntity(state.selected.entity);
      if (!shape) { alert('Выбранная фигура не замкнута (нужна окружность или замкнутая полилиния).'); return; }
      st.outlineShape = shape;
      updateOutlineInfo();
      resetHeightmapPlan();
    });

    $('btn-hm-auto-holes').addEventListener('click', () => {
      const excludeId = st.outlineShape ? st.outlineShape.entityId : null;
      const entities = getSourceEntities();
      const ids = new Set(TC.heightmap.autoSelectCircleIds(entities, excludeId));
      const existingIds = new Set(st.exclusions.map(s => s.entityId));
      entities.forEach(e => {
        if (ids.has(e.id) && !existingIds.has(e.id)) {
          const shape = TC.heightmap.shapeFromEntity(e);
          if (shape) st.exclusions.push(shape);
        }
      });
      renderExclusionList();
      resetHeightmapPlan();
    });

    $('btn-hm-add-exclusion').addEventListener('click', () => {
      if (!state.selected) return;
      const shape = TC.heightmap.shapeFromEntity(state.selected.entity);
      if (!shape) { alert('Выбранная фигура не замкнута (нужна окружность или замкнутая полилиния).'); return; }
      if (st.exclusions.some(s => s.entityId === shape.entityId)) return;
      st.exclusions.push(shape);
      renderExclusionList();
      resetHeightmapPlan();
    });

    $('hm-lock-xy').addEventListener('change', e => {
      $('hm-step-y').disabled = e.target.checked;
      if (e.target.checked) $('hm-step-y').value = $('hm-step-x').value;
    });
    $('hm-step-x').addEventListener('input', () => { if ($('hm-lock-xy').checked) $('hm-step-y').value = $('hm-step-x').value; });

    $('btn-hm-build-grid').addEventListener('click', () => {
      if (!st.outlineShape) { alert('Сначала определите контур платы.'); return; }
      const opts = {
        stepX: Math.max(0.1, parseFloat($('hm-step-x').value) || 5),
        stepY: Math.max(0.1, parseFloat($('hm-step-y').value) || 5),
        lockXY: $('hm-lock-xy').checked,
        margin: Math.max(0, parseFloat($('hm-margin').value) || 0),
      };
      const plan = TC.heightmap.planGrid(st.outlineShape, st.exclusions, opts);
      const order = TC.heightmap.serpentineOrder(plan);
      st.plan = plan;
      st.order = order;
      st.liveSamples = [];
      st.samples = [];
      const totalCells = plan.pointsX * plan.pointsY;
      $('hm-grid-info').textContent =
        `${plan.pointsX}×${plan.pointsY} точек (шаг ${plan.actualStepX.toFixed(3)}×${plan.actualStepY.toFixed(3)} мм), ` +
        `к сканированию: ${order.length} из ${totalCells}`;
      if (order.length) {
        const t = getSourceTransform();
        const first = t ? TC.geo.transformPoint(t, order[0].x, order[0].y) : { x: order[0].x, y: order[0].y };
        $('hm-first-point-info').textContent =
          `Первая точка (реальные координаты станка): X${first.x.toFixed(3)} Y${first.y.toFixed(3)} — подведите щуп джогом сюда перед стартом.`;
      } else {
        $('hm-first-point-info').textContent = 'Нет ни одной точки для сканирования — проверьте контур/исключения/отступ.';
      }
      renderHeightmapOverlay();
      updateScanButtons();
    });

    $('btn-hm-scan').addEventListener('click', startHeightmapScan);
    $('btn-hm-abort').addEventListener('click', () => {
      TC.serial.cancelPending('Скан остановлен пользователем');
      TC.serial.softReset();
    });

    $('btn-hm-download-map').addEventListener('click', () => {
      if (!st.samples.length || !st.plan) return;
      const xml = TC.heightmap.buildMapXml(st.samples, st.plan.pointsX, st.plan.pointsY);
      TC.heightmap.downloadMap(xml, 'heightmap.map');
    });

    updateOutlineInfo();
    renderExclusionList();
    updateHeightmapSelectionButtons();
    updateScanButtons();
  }

  document.addEventListener('DOMContentLoaded', init);
})();
