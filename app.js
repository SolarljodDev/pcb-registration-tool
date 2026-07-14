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

  function applyLayerVisualState(layerNum) {
    const st = state.layers[layerNum];
    st.groupEl.style.display = st.visible ? '' : 'none';
    st.groupEl.style.opacity = String(st.opacity);
    if (layerNum === 2) {
      st.groupEl.setAttribute('transform', st.transform ? affineToSvgTransform(st.transform) : '');
    }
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
      return;
    }
    const { fileLayer, entity, center } = state.selected;
    let html = `<div><span class="k">Слой:</span> ${fileLayer} &nbsp; <span class="k">Тип:</span> ${entity.type}</div>`;
    html += `<div style="margin-top:4px;"><span class="k">${center.label}</span></div>`;
    html += `<div>X = ${center.x.toFixed(4)}</div><div>Y = ${center.y.toFixed(4)}</div>`;
    if (center.radius != null) html += `<div><span class="k">R =</span> ${center.radius.toFixed(4)}</div>`;
    infoEl.innerHTML = html;
    btn.disabled = false;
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
    applyLayerVisualState(2);
    renderTransformResult(fit);
    updateTransformBadge();
    $('btn-export').disabled = state.layers[2].items.length === 0;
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
    applyLayerVisualState(2);
    $('transform-result').innerHTML = '';
    updateTransformBadge();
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
      const text = TC.gcodeWriter.generate(item.program, t);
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

  document.addEventListener('DOMContentLoaded', init);
})();
