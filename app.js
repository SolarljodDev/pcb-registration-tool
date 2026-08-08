// Application wiring: state, file loading, rendering, selection, reference
// points, transform computation and DXF/G-code export.
(function () {
  const GCODE_EXTS = ['nc', 'gcode', 'ngc', 'tap', 'cnc', 'din'];

  const state = {
    layers: {
      1: { entities: [], fileName: null, fileExt: null, kind: 'vector', program: null, groupEl: null, visible: true, opacity: 1, transform: null },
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
      step: null, // arc-length spacing the current `order` was sampled at
      order: [],
      liveSamples: [],
      samples: [],
      scanning: false,
      selected: new Set(), // indices into `order`, click-selected for re-measure
      currentPoint: null, // nominal {x,y} of the point currently being probed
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
    wireHeightmapContextMenu();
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
        $('btn-hm-export-layer1').disabled = st.kind !== 'gcode' || !st.program;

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
    const opts = { zoom: viewport ? viewport.zoom : null };
    for (const e of st.entities) st.groupEl.appendChild(TC.render.buildEntityGroup(e, opts));
    applyLayerVisualState(layerNum);
  }

  // Both layers preview the computed transform - the board itself sits on the
  // table rotated/offset (that's what the ref points measured), so leaving
  // layer 1 pinned to raw file coordinates while layer 2 flies off to match is
  // what looked wrong. They can differ by the mirror though: layer 1 is the top
  // side, milled first and now clamped face down, so it really is mirrored in
  // machine coordinates; layer 2 faces up under the spindle and must not be.
  // See layer2Transform() - each layer keeps its own matrix.
  function applyLayerVisualState(layerNum) {
    const st = state.layers[layerNum];
    st.groupEl.style.display = st.visible ? '' : 'none';
    st.groupEl.style.opacity = String(st.opacity);
    st.groupEl.setAttribute('transform', st.transform ? affineToSvgTransform(st.transform) : '');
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
      const hmPoint = e.target.closest('.tc-heightmap-point');
      if (hmPoint) {
        if (state.heightmap.scanning) return;
        toggleHeightmapPointSelection(parseInt(hmPoint.dataset.orderIdx, 10));
        return;
      }
      const target = e.target.closest('.tc-entity');
      if (!target) { clearSelection(); return; }
      const layerGroup = target.closest('.tc-layer');
      const fileLayer = parseInt(layerGroup.dataset.fileLayer, 10);
      const entityId = parseInt(target.dataset.entityId, 10);
      selectEntity(fileLayer, entityId);
    });

    stage.addEventListener('contextmenu', e => {
      const hmPoint = e.target.closest('.tc-heightmap-point');
      if (!hmPoint || state.heightmap.scanning) { hideHeightmapContextMenu(); return; }
      e.preventDefault();
      const idx = parseInt(hmPoint.dataset.orderIdx, 10);
      if (!state.heightmap.selected.has(idx)) {
        state.heightmap.selected.clear();
        state.heightmap.selected.add(idx);
        renderHeightmapOverlay();
      }
      showHeightmapContextMenu(e.clientX, e.clientY);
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
    // Heightmap dot markers are sized in world units from the current zoom
    // (see createHeightmapPoint) so they read as a fixed pixel size on
    // screen - re-render them whenever zoom changes so that holds live
    // during interactive zoom, not just right after building the grid.
    if (state.heightmap.order.length) renderHeightmapOverlay();
    // Z-movement point markers (drill/vertical-move entities) use the same
    // fixed-screen-size logic (see buildEntityGroup's 'point' case) - update
    // their radius in place rather than a full renderLayer(), which would
    // rebuild every entity (lines, arcs, ...) on every wheel-zoom tick and
    // is needlessly expensive for a file with thousands of them.
    const r = 3 / viewport.zoom;
    document.querySelectorAll('.tc-type-point circle').forEach(c => c.setAttribute('r', r));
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
    $('btn-export-ref').addEventListener('click', exportRefTable);
    $('btn-import-ref').addEventListener('click', () => $('ref-csv-input').click());
    $('ref-csv-input').addEventListener('change', e => {
      const file = e.target.files[0];
      if (file) importRefTable(file);
      e.target.value = '';
    });
  }

  // Parses the same ';'-separated format exportRefTable writes (also accepts
  // ','). Rows are matched by column count, not by header text, so a header
  // row is skipped simply because its cells fail to parse as numbers - no
  // special-casing needed. A leading '#' index column is optional and ignored.
  function parseRefCsv(text) {
    const lines = text.replace(/^﻿/, '').split(/\r?\n/).filter(l => l.trim() !== '');
    const rows = [];
    for (const line of lines) {
      const sep = line.includes(';') ? ';' : ',';
      const parts = line.split(sep).map(s => s.trim());
      if (parts.length < 4) continue;
      const cells = parts.length >= 5 ? parts.slice(parts.length - 4) : parts.slice(0, 4);
      const nums = cells.map(c => (c === '' ? null : parseFloat(c)));
      if (nums.some(n => n != null && Number.isNaN(n))) continue; // header or junk row
      if (nums.every(n => n == null)) continue;
      rows.push({ nomX: nums[0], nomY: nums[1], measX: nums[2], measY: nums[3] });
    }
    return rows;
  }

  function importRefTable(file) {
    const reader = new FileReader();
    reader.onload = () => {
      const rows = parseRefCsv(String(reader.result));
      if (!rows.length) { alert('Не удалось найти точки в файле — проверьте формат (см. подсказку под таблицей).'); return; }
      const hasData = state.refPoints.some(p => p.nomX != null || p.nomY != null || p.measX != null || p.measY != null);
      if (hasData && !confirm(`Заменить текущую таблицу (${state.refPoints.length} точек) на ${rows.length} точек из файла?`)) return;
      state.refPoints = rows.map(r => ({ id: state.nextRefId++, ...r }));
      state.selectedRefId = null;
      renderRefTable();
      renderNominalMarkers();
      updateOffsetButtonState();
    };
    reader.onerror = () => alert('Не удалось прочитать файл.');
    reader.readAsText(file);
  }

  // Semicolon-separated with dot decimals: opens straight into Excel with a
  // Russian locale (which reads ';' as the field separator) while staying
  // machine-readable. Empty cells stay empty rather than becoming 0, so a
  // half-filled table survives the round trip.
  function exportRefTable() {
    const num = v => (v == null ? '' : String(v));
    const rows = [['#', 'Ном. X', 'Ном. Y', 'Факт X', 'Факт Y'].join(';')];
    state.refPoints.forEach((rp, i) => {
      rows.push([i + 1, num(rp.nomX), num(rp.nomY), num(rp.measX), num(rp.measY)].join(';'));
    });
    // BOM so Excel detects UTF-8 and the Cyrillic header is not mojibake.
    downloadText('﻿' + rows.join('\r\n') + '\r\n', 'ref-points.csv', 'text/csv');
  }

  function downloadText(text, filename, mime) {
    const url = URL.createObjectURL(new Blob([text], { type: mime || 'text/plain' }));
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    setTimeout(() => URL.revokeObjectURL(url), 1000);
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
    $('btn-export-ref').disabled = n === 0;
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
    const reapply = () => { if (state.transformResult) applyFit(state.transformResult); };
    $('no-flip-layer2').addEventListener('change', () => { updateFlipAxisState(); reapply(); });
    $('flip-axis-mode').addEventListener('change', () => { updateFlipAxisState(); reapply(); });
    $('flip-axis-value').addEventListener('input', reapply);
    updateFlipAxisState();
  }

  function updateFlipAxisState() {
    const on = $('no-flip-layer2').checked;
    const mode = $('flip-axis-mode').value;
    $('flip-axis-mode').disabled = !on;
    $('flip-axis-value').disabled = !on || mode === 'auto';
  }

  // The flip axis to un-mirror layer 2 about, or null to let removeReflection
  // estimate it from the fit. An axis that is off by d shifts layer 2 by 2*d
  // across the whole board, so an exact number from CAM beats the estimate.
  function flipAxisOverride() {
    const mode = $('flip-axis-mode').value;
    if (mode === 'auto') return null;
    const v = parseFloat($('flip-axis-value').value);
    return Number.isFinite(v) ? { dir: mode, value: v } : null;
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
    // Centroid of the nominal points - the seed un-mirroring locates the flip
    // axis from (see TC.geo.removeReflection); the centroid is the point least
    // sensitive to the fit's residual rotation.
    fit.pivot = {
      x: pts.reduce((s, p) => s + p.nx, 0) / pts.length,
      y: pts.reduce((s, p) => s + p.ny, 0) / pts.length,
    };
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
      pivot: { x: rp.nomX, y: rp.nomY },
      residuals: [{ index: 0, dx: 0, dy: 0, dist: 0 }],
      rms: 0,
    };
    applyFit(fit);
  }

  // The matrix actually applied to layer 2 (preview and export). Layer 2 is the
  // side facing up under the spindle after the flip, and its file is already
  // drawn for that orientation - so with "не переворачивать слой 2" ticked the
  // mirror the ref points picked up is stripped and only the rotation / stretch
  // / offset part is applied. Layer 1 (now clamped face down) keeps the raw fit.
  function layer2Transform(fit) {
    if (!fit) return null;
    if (!$('no-flip-layer2').checked) return fit.t;
    return TC.geo.removeReflection(fit.t, fit.pivot, flipAxisOverride());
  }

  function applyFit(fit) {
    state.transformResult = fit;
    state.layers[1].transform = fit.t;
    state.layers[2].transform = layer2Transform(fit);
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
    const t2 = layer2Transform(fit);
    if (t2 !== fit.t && (t2.a !== fit.t.a || t2.b !== fit.t.b || t2.c !== fit.t.c || t2.d !== fit.t.d)) {
      const dec2 = TC.geo.decompose(t2);
      html += `<div class="hint" style="margin-top:8px;">Отражение убрано из преобразования слоя 2 — к нему применяются только поворот ` +
        `${dec2.rotationDeg.toFixed(3)}°, масштаб ${dec2.scaleMajor.toFixed(5)}/${dec2.scaleMinor.toFixed(5)} и смещение. ` +
        `Матрица выше (с отражением) остаётся у слоя 1, который после переворота лежит лицом вниз.`;
      const est = TC.geo.reflectionAxis(fit.t, fit.pivot);
      const used = flipAxisOverride();
      if (est) {
        html += `<br>Ось переворота, оценённая по реперам: <b>${est.dir.toUpperCase()} = ${est.value.toFixed(4)}</b>`;
        if (used) {
          html += `; задана вручную: <b>${used.dir.toUpperCase()} = ${used.value.toFixed(4)}</b>`;
          if (used.dir === est.dir) {
            const shift = 2 * Math.abs(used.value - est.value);
            html += ` — расхождение с оценкой ${(used.value - est.value).toFixed(4)}, это ${shift.toFixed(4)} мм сдвига слоя 2.`;
          } else {
            html += ` — направление оси не совпадает с оценённым, проверьте, вокруг какой оси переворачивается плата.`;
          }
        } else {
          html += ` (используется). Если слои 1 и 2 разъезжаются на одинаковую величину по всей плате — задайте ось числом.`;
        }
      }
      html += `</div>`;
      html += `<div class="matrix-display">x' = ${t2.a.toFixed(6)}·x + ${t2.b.toFixed(6)}·y + ${t2.tx.toFixed(4)}\ny' = ${t2.c.toFixed(6)}·x + ${t2.d.toFixed(6)}·y + ${t2.ty.toFixed(4)}</div>`;
    }
    html += `<table style="margin-top:6px;"><thead><tr><th>#</th><th>Δx</th><th>Δy</th><th>Δ</th></tr></thead><tbody>`;
    fit.residuals.forEach(r => {
      html += `<tr><td>${r.index + 1}</td><td>${r.dx.toFixed(4)}</td><td>${r.dy.toFixed(4)}</td><td>${r.dist.toFixed(4)}</td></tr>`;
    });
    html += `</tbody></table>`;
    resultEl.innerHTML = html;
  }

  function resetTransform() {
    state.transformResult = null;
    state.layers[1].transform = null;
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
      const hmOn = state.heightmap.sourceLayer === 2 && $('hm-apply-export').checked && state.heightmap.samples.length > 0;
      hint.textContent = 'Экспортируется исходный G-code слоя 2 с применённым преобразованием к координатам X/Y всех перемещений, дуг (G2/G3) и циклов сверления — остальные команды (F, S, M, Z, комментарии) не изменяются. ' +
        (hmOn ? 'Карта высот СЕЙЧАС ПРИМЕНЯЕТСЯ к Z.' : 'Карта высот НЕ применяется (источник карты — не слой 2, чекбокс выключен, или скана ещё не было).');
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
      const hm = getHeightmapForExport(2);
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
    state.heightmap.step = null;
    state.heightmap.order = [];
    state.heightmap.liveSamples = [];
    state.heightmap.samples = [];
    state.heightmap.selected.clear();
    $('btn-hm-download-map').disabled = true;
    $('btn-hm-rebase-zero').disabled = true;
    $('hm-grid-info').textContent = '';
    $('hm-first-point-info').textContent = 'Перед стартом подведите щуп джогом точно над первой точкой сетки на небольшой безопасной высоте.';
    $('hm-progress').textContent = '';
    renderHeightmapOverlay();
    updateScanButtons();
  }

  function updateOutlineInfo() {
    const el = $('hm-outline-info');
    const s = state.heightmap.outlineShape;
    el.textContent = s
      ? s.synthetic
        ? `Контур: обтягивающий (авто, замкнутых фигур не найдено), площадь ${s.area.toFixed(2)}`
        : `Контур: ${s.kind === 'circle' ? 'окружность' : 'полилиния'} (id ${s.entityId}), площадь ${s.area.toFixed(2)}`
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

  function updateFirstPointInfo() {
    const st = state.heightmap;
    if (!st.order.length) { $('hm-first-point-info').textContent = 'Нет ни одной точки для сканирования.'; return; }
    const t = getSourceTransform();
    const first = t ? TC.geo.transformPoint(t, st.order[0].x, st.order[0].y) : { x: st.order[0].x, y: st.order[0].y };
    $('hm-first-point-info').textContent = $('hm-auto-move-first').checked
      ? `Первая точка (реальные координаты станка): X${first.x.toFixed(3)} Y${first.y.toFixed(3)} — станок подъедет сюда автоматически перед стартом.`
      : `Первая точка (реальные координаты станка): X${first.x.toFixed(3)} Y${first.y.toFixed(3)} — подведите щуп джогом сюда перед стартом.`;
  }

  // "сохранить существующий ноль Z" is meaningless once "обнулить Z" is on
  // (G92 there redefines the datum at point 0 regardless), so grey it out
  // instead of leaving two checkboxes that silently fight over the same z0.
  function updateKeepZOriginState() {
    const zeroing = $('hm-zero-z').checked;
    $('hm-keep-z-origin').disabled = zeroing;
    if (zeroing) $('hm-keep-z-origin').checked = false;
  }

  // ---------------- heightmap point selection / re-measure ----------------
  function toggleHeightmapPointSelection(idx) {
    const sel = state.heightmap.selected;
    if (sel.has(idx)) sel.delete(idx); else sel.add(idx);
    renderHeightmapOverlay();
  }

  function showHeightmapContextMenu(clientX, clientY) {
    const n = state.heightmap.selected.size;
    if (!n) { hideHeightmapContextMenu(); return; }
    const menu = $('hm-context-menu');
    $('hm-context-count').textContent = n;
    menu.style.left = clientX + 'px';
    menu.style.top = clientY + 'px';
    menu.style.display = 'block';
  }

  function hideHeightmapContextMenu() {
    $('hm-context-menu').style.display = 'none';
  }

  function wireHeightmapContextMenu() {
    $('hm-context-remeasure').addEventListener('click', () => {
      hideHeightmapContextMenu();
      remeasureSelectedPoints();
    });
    document.addEventListener('click', e => {
      if (!e.target.closest('#hm-context-menu')) hideHeightmapContextMenu();
    });
    window.addEventListener('blur', hideHeightmapContextMenu);
  }

  function renderHeightmapOverlay() {
    const group = $('heightmap-group');
    group.innerHTML = '';
    const st = state.heightmap;
    const t = getSourceTransform();

    if (st.outlineShape) group.appendChild(TC.render.createShapeHighlight(transformShapeForDisplay(st.outlineShape, t), 'outline'));
    st.exclusions.forEach(h => group.appendChild(TC.render.createShapeHighlight(transformShapeForDisplay(h, t), 'hole')));

    if (!st.order.length) return;
    const liveSamples = st.liveSamples;
    let zmin = Infinity, zmax = -Infinity;
    liveSamples.forEach(s => { zmin = Math.min(zmin, s.z); zmax = Math.max(zmax, s.z); });
    const findSample = (x, y) => liveSamples.find(s => Math.abs(s.nomX - x) < 1e-6 && Math.abs(s.nomY - y) < 1e-6);
    const realPts = st.order.map(pt => t ? TC.geo.transformPoint(t, pt.x, pt.y) : { x: pt.x, y: pt.y });

    // Purely cosmetic - the mesh topology only depends on XY, so this is the
    // same triangulation the interpolator will build once real Z values
    // exist (see makeTriInterpolator). Drawn first so the point markers sit
    // on top of it.
    const edges = TC.heightmap.triangulateEdges(realPts);
    if (edges.length) group.appendChild(TC.render.createTriangulationMesh(edges));

    // Every point in `order` sits directly on real cut geometry (see
    // sampleAlongPath) - there's no "excluded" status to show here, unlike
    // the old grid+outline approach.
    st.order.forEach((pt, i) => {
      const real = realPts[i];
      const s = findSample(pt.x, pt.y);
      const opts = { orderIdx: i, selected: st.selected.has(i) };
      if (s) {
        const norm = zmax > zmin ? (s.z - zmin) / (zmax - zmin) : 0.5;
        group.appendChild(TC.render.createHeightmapPoint(real.x, real.y, 'measured', norm, viewport.zoom, opts));
      } else {
        group.appendChild(TC.render.createHeightmapPoint(real.x, real.y, 'pending', null, viewport.zoom, opts));
      }
    });

    // The point currently being probed (set via runScan's onStart callback)
    // gets a green ring - same color as the board outline highlight.
    if (st.currentPoint) {
      const cur = t ? TC.geo.transformPoint(t, st.currentPoint.x, st.currentPoint.y) : st.currentPoint;
      group.appendChild(TC.render.createHeightmapCurrentRing(cur.x, cur.y, viewport.zoom));
    }
  }

  function updateScanButtons() {
    const st = state.heightmap;
    const needsTransform2 = st.sourceLayer === 2 && !state.layers[2].transform;
    const ready = TC.serial.connected && st.order.length > 0 && !st.scanning && !needsTransform2;
    $('btn-hm-scan').disabled = !ready;
    $('btn-hm-abort').disabled = !st.scanning;

    let reason = '';
    if (!st.scanning) {
      if (!TC.serial.connected) reason = 'Кнопка неактивна: сначала подключитесь к станку.';
      else if (!st.order.length) reason = 'Кнопка неактивна: сначала постройте точки сканирования.';
      else if (needsTransform2) reason = 'Кнопка неактивна: сначала рассчитайте преобразование слоя 2 («Рассчитать преобразование»).';
    }
    $('hm-scan-block-reason').textContent = reason;
  }

  function readScanParams() {
    const step = state.heightmap.step || 5;
    return {
      firstDescent: parseFloat($('hm-first-descent').value) || 3,
      hopHeight: parseFloat($('hm-hop-height').value) || 0.3,
      travelHeight: parseFloat($('hm-travel-height').value) || 1,
      probeFeed: parseFloat($('hm-probe-feed').value) || 60,
      doubleTouch: $('hm-double-touch').checked,
      zeroZAtFirst: $('hm-zero-z').checked,
      keepZOrigin: $('hm-keep-z-origin').checked,
      autoMoveToFirst: $('hm-auto-move-first').checked,
      ignoreMisses: $('hm-ignore-misses').checked,
      // A path-sampled/nearest-neighbour move between adjacent points is
      // normally ~step (grid case) or ~step*(1+tolerance) (path case) - flag
      // anything past ~2.5x that as a big jump. See isBigJump in heightmap.js.
      bigJumpDist: step * 2.5,
    };
  }

  // `forLayer`: which layer is actually being exported (1 or 2). Samples are
  // only meaningful in the coordinate space of whichever layer was scanned
  // (state.heightmap.sourceLayer) - applying layer-1-sourced samples to a
  // layer-2 export (or vice versa) would query the interpolator with XY from
  // a different coordinate space than it was built from, silently producing
  // nonsense compensation. Layer 1 has no separate toggle (see
  // hm-apply-export-row's visibility in wireHeightmapUI) - if that's the
  // scanned layer, its dedicated export button is the only reason to have
  // scanned it, so compensation is just always on there.
  function getHeightmapForExport(forLayer) {
    const st = state.heightmap;
    if (st.sourceLayer !== forLayer || !st.samples.length) return null;
    if (st.sourceLayer === 2 && !$('hm-apply-export').checked) return null;
    // Re-derive each sample's real/work XY from its transform-independent
    // nomX/nomY through the transform that's active RIGHT NOW, instead of
    // trusting the x/y stored on the sample (computed once, from whatever
    // transform was active back when the scan ran). Ref points/the transform
    // can legitimately be recomputed after a scan (a re-measurement, a fixed
    // typo, a completely different registration) without anyone re-scanning
    // the board - state.layers[2].transform has no memory of what it was at
    // scan time, so nothing else could catch that drift. Skipping this once
    // silently sent gcode-writer.js's compensation lookups to the wrong
    // physical spot on the board - it queries every point through the SAME
    // "current transform" tp() the exported G-code XY itself uses, so any
    // mismatch between that and the samples' own frame reads as bogus,
    // sometimes even out-of-range Z corrections, not a shifted-but-plausible
    // map. See getSourceTransform() - layer 1 scans always used transform via
    // `null` (no registration transform exists for that layer, unaffected).
    const t = getSourceTransform();
    const samples = t
      ? st.samples.map(s => { const p = TC.geo.transformPoint(t, s.nomX, s.nomY); return { ...s, x: p.x, y: p.y }; })
      : st.samples;
    return {
      interpolate: TC.heightmap.makeInterpolator(samples),
      maxSegmentLength: st.step || 5,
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
    st.selected.clear();
    updateScanButtons();
    const params = readScanParams();
    try {
      let missCount = 0;
      const samples = await TC.heightmap.runScan(TC.serial, st.order, transform, params, {
        onStart(idx, total, pt) {
          st.currentPoint = pt;
          renderHeightmapOverlay();
        },
        onProgress(done, total, sample) {
          $('hm-progress').textContent = `Точка ${done}/${total}` + (missCount ? ` (промахов: ${missCount})` : '');
          st.liveSamples.push(sample);
          renderHeightmapOverlay();
        },
        onMiss(idx, total, sample) {
          missCount++;
          $('hm-progress').textContent = `Точка ${idx + 1}/${total}: промах щупа, пропускаю (промахов: ${missCount})`;
          if (sample.x != null) st.liveSamples.push(sample);
          renderHeightmapOverlay();
        },
      });
      st.samples = samples;
      $('hm-progress').textContent = `Готово: измерено ${samples.length} точек` + (missCount ? `, промахов: ${missCount} (высота приравнена к соседней)` : '');
      $('btn-hm-download-map').disabled = false;
      $('btn-hm-rebase-zero').disabled = false;
    } catch (err) {
      $('hm-progress').textContent = 'Остановлено: ' + err.message;
    } finally {
      st.scanning = false;
      st.currentPoint = null;
      updateScanButtons();
      renderHeightmapOverlay();
      updateExportLabel();
    }
  }

  // Re-probes only the given already-scanned points (selected via click in
  // the viewport - see toggleHeightmapPointSelection) instead of the whole
  // board. Re-baselines the fresh readings against the *existing* sample at
  // the first re-measured point: runScan's z0 is always relative to
  // whichever point happens to be first in whatever list it's given, so a
  // partial re-scan produces deltas relative to *this* subset's first touch,
  // not the original full scan's z0 - shifting by the old sample's already-
  // correct relative Z re-anchors the new readings into the same frame as
  // every untouched sample, instead of introducing a step discontinuity
  // right at the re-measured points.
  async function remeasureSelectedPoints() {
    const st = state.heightmap;
    const indices = Array.from(st.selected).sort((a, b) => a - b);
    if (!indices.length || st.scanning) return;
    if (!TC.serial.connected) { alert('Сначала подключитесь к станку.'); return; }
    const transform = getSourceTransform();
    if (st.sourceLayer === 2 && !transform) { alert('Сначала рассчитайте преобразование слоя 2.'); return; }

    const subset = TC.heightmap.nearestNeighborOrderFromPoints(indices.map(i => st.order[i]));
    const key = (x, y) => x.toFixed(6) + ',' + y.toFixed(6);
    const oldSample0 = st.samples.find(s => key(s.nomX, s.nomY) === key(subset[0].x, subset[0].y));
    if (!oldSample0) { alert('Нет исходного замера для первой из выбранных точек - сначала выполните полный скан.'); return; }

    const first = transform ? TC.geo.transformPoint(transform, subset[0].x, subset[0].y) : { x: subset[0].x, y: subset[0].y };
    // Unlike a fresh scan, the transform and approximate board height are
    // already known-good (this board was already scanned once), so this
    // moves to point 0 automatically instead of requiring a manual jog - see
    // params.autoMoveToFirst / runScan's header comment for the safe-height
    // clearance that makes that OK to do unattended.
    if (!confirm(`Перемерить ${subset.length} точек?\n\nСтанок автоматически подъедет к первой из них (реальные координаты станка: X${first.x.toFixed(3)} Y${first.y.toFixed(3)}) и начнёт перемер. Продолжить?`)) return;

    st.scanning = true;
    updateScanButtons();
    $('hm-progress').textContent = 'Перемер точек...';
    // Never re-zero Z, and never keep an absolute WCS origin, during a
    // re-measure, regardless of either scan-params checkbox - it must stay
    // self-relative to the re-measured subset's own point 0 (that's exactly
    // what the rebase below relies on: newSamples[0].z === 0).
    const params = { ...readScanParams(), autoMoveToFirst: true, zeroZAtFirst: false, keepZOrigin: false };
    try {
      let missCount = 0;
      const newSamples = await TC.heightmap.runScan(TC.serial, subset, transform, params, {
        onStart(idx, total, pt) {
          st.currentPoint = pt;
          renderHeightmapOverlay();
        },
        onProgress(done, total) {
          $('hm-progress').textContent = `Перемер: точка ${done}/${total}` + (missCount ? ` (промахов: ${missCount})` : '');
        },
        onMiss(idx, total) {
          missCount++;
          $('hm-progress').textContent = `Перемер: точка ${idx + 1}/${total}: промах щупа, пропускаю (промахов: ${missCount})`;
        },
      });
      const rebase = oldSample0.z - newSamples[0].z;
      const adjusted = newSamples.map(s => ({ ...s, z: s.z + rebase }));
      const byKey = new Map(adjusted.map(s => [key(s.nomX, s.nomY), s]));
      st.samples = st.samples.filter(s => !byKey.has(key(s.nomX, s.nomY))).concat(adjusted);
      st.liveSamples = st.liveSamples.filter(s => !byKey.has(key(s.nomX, s.nomY))).concat(adjusted);
      st.selected.clear();
      $('hm-progress').textContent = `Перемер завершён: обновлено ${adjusted.length} точек.`;
    } catch (err) {
      $('hm-progress').textContent = 'Перемер остановлен: ' + err.message;
    } finally {
      st.scanning = false;
      st.currentPoint = null;
      updateScanButtons();
      renderHeightmapOverlay();
      updateExportLabel();
    }
  }

  // Shifts every in-memory sample by a constant so the scan's own first grid
  // point reads exactly Z=0 - a manual correction for when that point came
  // out non-zero despite "обнулить Z"/zeroZAtFirst having been ticked during
  // the scan (should have forced it via G92 on the real machine; if it didn't
  // land at 0 here, something desynced the two after the fact).
  //
  // Deliberately edits st.samples/st.liveSamples directly, NOT the downloaded
  // .map file: buildMapXml's file is only ever a snapshot for viewing in
  // ioSender (see the hint text next to that button) - gcode-writer.js's
  // actual compensation reads getHeightmapForExport(), which reads these
  // exact fields. A shift applied only to an already-downloaded .map file
  // would fix nothing here; this is the one place that actually matters.
  function rebaseHeightmapToFirstPoint() {
    const st = state.heightmap;
    if (!st.samples.length || !st.order.length) return;
    const key = (x, y) => x.toFixed(6) + ',' + y.toFixed(6);
    const first = st.order[0];
    const ref = st.samples.find(s => key(s.nomX, s.nomY) === key(first.x, first.y));
    if (!ref) { alert('Не найден замер для первой точки сетки.'); return; }
    if (Math.abs(ref.z) < 1e-6) { alert('Первая точка уже на нуле (Z=0) - править нечего.'); return; }
    const shift = ref.z;
    if (!confirm(`Первая точка сейчас Z=${shift.toFixed(4)}. Сдвинуть всю карту (${st.samples.length} точек) на ${(-shift).toFixed(4)} мм, чтобы она стала Z=0?`)) return;
    st.samples = st.samples.map(s => ({ ...s, z: s.z - shift }));
    st.liveSamples = st.liveSamples.map(s => ({ ...s, z: s.z - shift }));
    renderHeightmapOverlay();
    updateExportLabel();
    $('hm-progress').textContent = `Карта сдвинута на ${(-shift).toFixed(4)} мм - первая точка теперь Z=0.`;
  }

  // Only meaningful when layer 2 is the height-map source: layer 2's export
  // serves both "just transform" and "transform + compensate" use cases, so
  // it needs a toggle. Layer 1 has no such ambiguity - its dedicated export
  // button is only ever used to get a height-compensated file, so
  // compensation is just always on there (see getHeightmapForExport).
  function updateApplyExportVisibility() {
    $('hm-apply-export-row').style.display = state.heightmap.sourceLayer === 2 ? '' : 'none';
  }

  function wireHeightmapUI() {
    const st = state.heightmap;

    $('hm-apply-export').addEventListener('change', updateExportLabel);
    updateApplyExportVisibility();

    $('hm-source-layer').addEventListener('change', e => {
      st.sourceLayer = parseInt(e.target.value, 10);
      st.outlineShape = null;
      st.exclusions = [];
      updateOutlineInfo();
      renderExclusionList();
      resetHeightmapPlan();
      updateHeightmapSelectionButtons();
      updateApplyExportVisibility();
      updateExportLabel();
    });

    $('btn-hm-detect-outline').addEventListener('click', () => {
      const shape = TC.heightmap.autoDetectOutline(getSourceEntities());
      if (!shape) { alert('На этом слое нет геометрии для определения контура.'); return; }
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

    $('hm-auto-move-first').addEventListener('change', updateFirstPointInfo);
    $('hm-zero-z').addEventListener('change', updateKeepZOriginState);
    updateKeepZOriginState();

    $('btn-hm-build-grid').addEventListener('click', () => {
      const step = Math.max(0.1, parseFloat($('hm-step-x').value) || 5);
      const margin = Math.max(0, parseFloat($('hm-margin').value) || 0);
      const points = TC.heightmap.sampleAlongPath(getSourceEntities(), step, { holes: st.exclusions, margin });
      const order = TC.heightmap.nearestNeighborOrderFromPoints(points);
      st.step = step;
      st.order = order;
      st.liveSamples = [];
      st.samples = [];
      $('hm-grid-info').textContent = order.length
        ? `${order.length} точек вдоль реза (шаг ${step.toFixed(3)} мм ±15%)`
        : 'Нет ни одной точки — на этом слое нет резов (G1/G2/G3)?';
      updateFirstPointInfo();
      renderHeightmapOverlay();
      updateScanButtons();
    });

    $('btn-hm-scan').addEventListener('click', startHeightmapScan);
    $('btn-hm-abort').addEventListener('click', () => {
      TC.serial.cancelPending('Скан остановлен пользователем');
      TC.serial.softReset();
    });

    $('btn-hm-download-map').addEventListener('click', () => {
      if (!st.samples.length) return;
      const step = st.step || 5;
      const xs = st.samples.map(s => s.x), ys = st.samples.map(s => s.y);
      const w = Math.max(...xs) - Math.min(...xs), h = Math.max(...ys) - Math.min(...ys);
      const sizeX = Math.max(2, Math.round(w / step) + 1);
      const sizeY = Math.max(2, Math.round(h / step) + 1);
      const xml = TC.heightmap.buildMapXml(st.samples, sizeX, sizeY);
      TC.heightmap.downloadMap(xml, 'heightmap.map');
    });

    $('btn-hm-rebase-zero').addEventListener('click', rebaseHeightmapToFirstPoint);

    // Layer 1 has no registration transform (it's usually the side you
    // scan and mill directly, nothing to align to) - the layer-2 export
    // button up top already applies the height map on top of its
    // transform, this is the equivalent for layer 1: same compensation,
    // transform simply omitted (null = identity, see gcode-writer.js).
    $('btn-hm-export-layer1').addEventListener('click', () => {
      const l1 = state.layers[1];
      if (l1.kind !== 'gcode' || !l1.program) return;
      const hm = getHeightmapForExport(1);
      if (!hm) {
        // Otherwise this silently downloads the file completely unchanged -
        // TC.gcodeWriter.generate falls straight back to program.rawText
        // when there's no transform and no heightmap, with no indication
        // anything was skipped.
        const reason = st.sourceLayer !== 1
          ? 'источник карты высот сейчас — слой 2, а не слой 1 (переключите источник и пересканируйте)'
          : 'нет замеров - сначала выполните скан';
        alert('Карта высот НЕ будет применена (' + reason + ') - файл скачается без изменений. Отменено.');
        return;
      }
      const baseName = (l1.fileName || 'layer1').replace(/\.[^.]+$/, '');
      const text = TC.gcodeWriter.generate(l1.program, null, hm);
      TC.gcodeWriter.download(text, baseName + '_heightmap.' + (l1.fileExt || 'nc'));
    });

    updateOutlineInfo();
    renderExclusionList();
    updateHeightmapSelectionButtons();
    updateScanButtons();
  }

  document.addEventListener('DOMContentLoaded', init);
})();
