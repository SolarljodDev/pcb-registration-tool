// Entity -> SVG DOM rendering, plus a pan/zoom viewport controller.
// World coordinates follow CAD convention (y up, angles CCW). The viewport
// bakes the y-flip into its transform so nothing else has to think about it.
window.TC = window.TC || {};
TC.render = (function () {
  const NS = 'http://www.w3.org/2000/svg';

  function el(tag, attrs) {
    const e = document.createElementNS(NS, tag);
    if (attrs) for (const k in attrs) e.setAttribute(k, attrs[k]);
    return e;
  }

  function arcPathD(cx, cy, r, startAngle, endAngle, moveTo) {
    const x1 = cx + r * Math.cos(startAngle), y1 = cy + r * Math.sin(startAngle);
    const x2 = cx + r * Math.cos(endAngle), y2 = cy + r * Math.sin(endAngle);
    const largeArc = (endAngle - startAngle) > Math.PI ? 1 : 0;
    const prefix = moveTo ? `M ${x1} ${y1} ` : '';
    return `${prefix}A ${r} ${r} 0 ${largeArc} 1 ${x2} ${y2}`;
  }

  function ellipsePoint(cx, cy, majorX, majorY, ratio, param) {
    const rot = Math.atan2(majorY, majorX);
    const major = Math.hypot(majorX, majorY);
    const minor = major * ratio;
    const lx = major * Math.cos(param), ly = minor * Math.sin(param);
    return {
      x: cx + lx * Math.cos(rot) - ly * Math.sin(rot),
      y: cy + lx * Math.sin(rot) + ly * Math.cos(rot),
    };
  }

  function polylinePathD(points, closed) {
    let d = `M ${points[0].x} ${points[0].y} `;
    const n = points.length;
    const segCount = closed ? n : n - 1;
    for (let i = 0; i < segCount; i++) {
      const p1 = points[i], p2 = points[(i + 1) % n];
      const bulge = p1.bulge || 0;
      if (Math.abs(bulge) > 1e-9) {
        const arc = TC.geo.bulgeToArc(p1, p2, bulge);
        if (arc) {
          const largeArc = (arc.endAngle - arc.startAngle) > Math.PI ? 1 : 0;
          d += `A ${arc.r} ${arc.r} 0 ${largeArc} 1 ${p2.x} ${p2.y} `;
          continue;
        }
      }
      d += `L ${p2.x} ${p2.y} `;
    }
    if (closed) d += 'Z';
    return d;
  }

  function entityBBox(e) {
    switch (e.type) {
      case 'line':
        return { minX: Math.min(e.x1, e.x2), minY: Math.min(e.y1, e.y2), maxX: Math.max(e.x1, e.x2), maxY: Math.max(e.y1, e.y2) };
      case 'circle':
      case 'arc':
        return { minX: e.cx - e.r, minY: e.cy - e.r, maxX: e.cx + e.r, maxY: e.cy + e.r };
      case 'ellipse': {
        const rad = Math.hypot(e.majorX, e.majorY);
        return { minX: e.cx - rad, minY: e.cy - rad, maxX: e.cx + rad, maxY: e.cy + rad };
      }
      case 'polyline': {
        const xs = e.points.map(p => p.x), ys = e.points.map(p => p.y);
        return { minX: Math.min(...xs), minY: Math.min(...ys), maxX: Math.max(...xs), maxY: Math.max(...ys) };
      }
      case 'point':
        return { minX: e.x, minY: e.y, maxX: e.x, maxY: e.y };
      default:
        return null;
    }
  }

  function unionBBox(boxes) {
    const valid = boxes.filter(Boolean);
    if (!valid.length) return null;
    return {
      minX: Math.min(...valid.map(b => b.minX)), minY: Math.min(...valid.map(b => b.minY)),
      maxX: Math.max(...valid.map(b => b.maxX)), maxY: Math.max(...valid.map(b => b.maxY)),
    };
  }

  // Returns the geometric "center" for a click / reference-point purposes.
  function computeEntityCenter(e) {
    switch (e.type) {
      case 'circle':
        return { x: e.cx, y: e.cy, kind: 'center', label: 'Центр окружности', radius: e.r };
      case 'arc':
        return { x: e.cx, y: e.cy, kind: 'center', label: 'Центр дуги', radius: e.r };
      case 'ellipse':
        return { x: e.cx, y: e.cy, kind: 'center', label: 'Центр эллипса', radius: Math.hypot(e.majorX, e.majorY) };
      case 'line':
        return { x: (e.x1 + e.x2) / 2, y: (e.y1 + e.y2) / 2, kind: 'midpoint', label: 'Середина отрезка' };
      case 'polyline': {
        const flat = TC.geo.flattenPolyline(e.points, e.closed);
        if (e.closed) {
          const c = TC.geo.polygonCentroid(flat);
          return { x: c.x, y: c.y, kind: 'centroid', label: 'Центр тяжести замкнутого контура' };
        }
        const sx = flat.reduce((s, p) => s + p.x, 0) / flat.length;
        const sy = flat.reduce((s, p) => s + p.y, 0) / flat.length;
        return { x: sx, y: sy, kind: 'average', label: 'Средняя точка (контур не замкнут)' };
      }
      case 'point':
        return { x: e.x, y: e.y, kind: 'point', label: 'Точка' };
      default:
        return null;
    }
  }

  function buildEntityGroup(entity, opts) {
    opts = opts || {};
    const g = el('g', { 'data-entity-id': entity.id, class: 'tc-entity tc-type-' + entity.type });
    const strokeAttrs = { fill: 'none', stroke: 'currentColor', 'vector-effect': 'non-scaling-stroke' };

    function addHitStroke(pathOrLine, extraAttrs) {
      const hit = pathOrLine.cloneNode(false);
      hit.setAttribute('stroke', 'transparent');
      hit.setAttribute('stroke-width', '14');
      hit.setAttribute('vector-effect', 'non-scaling-stroke');
      hit.setAttribute('fill', 'none');
      hit.setAttribute('pointer-events', 'stroke');
      g.appendChild(hit);
    }

    if (entity.type === 'line') {
      const lineAttrs = { x1: entity.x1, y1: entity.y1, x2: entity.x2, y2: entity.y2, ...strokeAttrs, 'pointer-events': 'none' };
      if (entity.rapid) lineAttrs['stroke-dasharray'] = '3 2';
      const line = el('line', lineAttrs);
      addHitStroke(line);
      g.appendChild(line);
    } else if (entity.type === 'circle') {
      const c = el('circle', { cx: entity.cx, cy: entity.cy, r: entity.r, ...strokeAttrs, fill: 'transparent', 'pointer-events': 'all' });
      g.appendChild(c);
    } else if (entity.type === 'arc') {
      const d = arcPathD(entity.cx, entity.cy, entity.r, entity.startAngle, entity.endAngle, true);
      const p = el('path', { d, ...strokeAttrs, 'pointer-events': 'none' });
      addHitStroke(p);
      g.appendChild(p);
    } else if (entity.type === 'ellipse') {
      const full = (entity.endParam - entity.startParam) >= Math.PI * 2 - 1e-6;
      if (full) {
        const rot = Math.atan2(entity.majorY, entity.majorX) * 180 / Math.PI;
        const major = Math.hypot(entity.majorX, entity.majorY);
        const e2 = el('ellipse', {
          cx: entity.cx, cy: entity.cy, rx: major, ry: major * entity.ratio,
          transform: `rotate(${rot} ${entity.cx} ${entity.cy})`,
          ...strokeAttrs, fill: 'transparent', 'pointer-events': 'all',
        });
        g.appendChild(e2);
      } else {
        const major = Math.hypot(entity.majorX, entity.majorY);
        const minor = major * entity.ratio;
        const rotDeg = Math.atan2(entity.majorY, entity.majorX) * 180 / Math.PI;
        const p1 = ellipsePoint(entity.cx, entity.cy, entity.majorX, entity.majorY, entity.ratio, entity.startParam);
        const p2 = ellipsePoint(entity.cx, entity.cy, entity.majorX, entity.majorY, entity.ratio, entity.endParam);
        const largeArc = (entity.endParam - entity.startParam) > Math.PI ? 1 : 0;
        const d = `M ${p1.x} ${p1.y} A ${major} ${minor} ${rotDeg} ${largeArc} 1 ${p2.x} ${p2.y}`;
        const p = el('path', { d, ...strokeAttrs, 'pointer-events': 'none' });
        addHitStroke(p);
        g.appendChild(p);
      }
    } else if (entity.type === 'polyline') {
      const d = polylinePathD(entity.points, entity.closed);
      const p = el('path', {
        d, ...strokeAttrs,
        fill: entity.closed ? 'transparent' : 'none',
        'pointer-events': entity.closed ? 'all' : 'none',
      });
      if (!entity.closed) addHitStroke(p);
      g.appendChild(p);
    } else if (entity.type === 'point') {
      // Z-movement markers (drilled holes / vertical-only moves - see
      // gcode-parser.js and dxf-parser.js) get the same fixed-screen-size
      // treatment as heightmap dots (createHeightmapPoint): radius from the
      // current zoom so they read as a constant few px regardless of board
      // size/zoom level, instead of a fixed mm radius that balloons on a
      // small, heavily-zoomed-in board.
      const pxRadius = 3;
      const r = opts.zoom ? pxRadius / opts.zoom : 0.6;
      const c = el('circle', { cx: entity.x, cy: entity.y, r, fill: 'currentColor', stroke: 'none', 'pointer-events': 'all' });
      g.appendChild(c);
    }
    return g;
  }

  function createMarker(x, y, cls, label) {
    const g = el('g', { class: 'tc-marker ' + (cls || ''), 'pointer-events': 'none' });
    const s = 3;
    g.appendChild(el('line', { x1: x - s, y1: y, x2: x + s, y2: y, 'vector-effect': 'non-scaling-stroke' }));
    g.appendChild(el('line', { x1: x, y1: y - s, x2: x, y2: y + s, 'vector-effect': 'non-scaling-stroke' }));
    g.appendChild(el('circle', { cx: x, cy: y, r: s * 0.6, fill: 'none', 'vector-effect': 'non-scaling-stroke' }));
    if (label != null) {
      // World coords are y-up and the viewport applies a y-flip - counter it
      // locally so the digit reads right-side up instead of mirrored.
      const lg = el('g', { transform: `translate(${x + s * 1.3} ${y + s * 1.3}) scale(1,-1)` });
      const t = el('text', { x: 0, y: 0, class: 'tc-marker-label' });
      t.textContent = String(label);
      lg.appendChild(t);
      g.appendChild(lg);
    }
    return g;
  }

  // A larger pulsing ring used to highlight the reference point currently
  // selected in the ref-points table (click a row to select it).
  function createHighlightRing(x, y) {
    const g = el('g', { class: 'tc-marker ref-point', 'pointer-events': 'none' });
    g.appendChild(el('circle', { cx: x, cy: y, r: 5, fill: 'none', 'vector-effect': 'non-scaling-stroke' }));
    return g;
  }

  // ---------------- height-map overlay ----------------
  // Simple two-color (cool -> warm) gradient for a normalized height in [0,1].
  function heightColor(tNorm) {
    const c = Math.max(0, Math.min(1, tNorm));
    const lo = [0x2b, 0x6c, 0xb0], hi = [0xc5, 0x30, 0x30];
    const rgb = lo.map((v, i) => Math.round(v + (hi[i] - v) * c));
    return `rgb(${rgb[0]},${rgb[1]},${rgb[2]})`;
  }

  // Draws one scan-point marker (already in world/screen coordinates - the
  // caller is responsible for running the point through the affine
  // transform first, so this stays a plain circle even under a sheared/
  // reflected transform instead of rendering as a distorted ellipse).
  // status: 'pending' | 'measured' | 'excluded'. zNorm (0..1) colors 'measured'.
  // `zoom` is the viewport's screen-px-per-world-unit factor (world coords
  // are mm) - the marker radius is computed from it so the dot always reads
  // as the same size on screen (a few px) regardless of how small the board
  // is or how far the view is zoomed in, instead of a fixed mm radius that
  // balloons on a small, heavily-zoomed-in board.
  // `opts.orderIdx` tags the marker so clicks can be traced back to its
  // index in the scan order (see app.js selection/re-measure handling);
  // `opts.selected` draws an extra selection-colored ring around it.
  function createHeightmapPoint(x, y, status, zNorm, zoom, opts) {
    opts = opts || {};
    const g = el('g', {
      class: 'tc-heightmap-point tc-hm-' + status + (opts.selected ? ' tc-hm-selected' : ''),
      'pointer-events': 'all',
    });
    if (opts.orderIdx != null) g.setAttribute('data-order-idx', opts.orderIdx);
    const pxRadius = 3;
    const s = zoom ? pxRadius / zoom : 1.1;
    if (status === 'excluded') {
      g.appendChild(el('line', { x1: x - s, y1: y - s, x2: x + s, y2: y + s, 'vector-effect': 'non-scaling-stroke' }));
      g.appendChild(el('line', { x1: x - s, y1: y + s, x2: x + s, y2: y - s, 'vector-effect': 'non-scaling-stroke' }));
    } else {
      const fill = status === 'measured' ? heightColor(zNorm == null ? 0.5 : zNorm) : 'none';
      g.appendChild(el('circle', { cx: x, cy: y, r: s, fill, 'vector-effect': 'non-scaling-stroke' }));
    }
    if (opts.selected) {
      g.appendChild(el('circle', { cx: x, cy: y, r: s * 2.2, fill: 'none', class: 'tc-hm-select-ring', 'vector-effect': 'non-scaling-stroke' }));
    }
    return g;
  }

  // Highlights the point currently being probed during a live scan - a
  // green ring (same color as the board outline highlight) around it.
  function createHeightmapCurrentRing(x, y, zoom) {
    const pxRadius = 6;
    const r = zoom ? pxRadius / zoom : 2.2;
    return el('circle', { cx: x, cy: y, r, class: 'tc-hm-current-ring', fill: 'none', 'vector-effect': 'non-scaling-stroke', 'pointer-events': 'none' });
  }

  // Delaunay mesh overlay (purely cosmetic - COMSOL-style triangulation
  // preview of the scan points). `edges`: [{x1,y1,x2,y2}] in world
  // coordinates, from TC.heightmap.triangulateEdges. All edges are combined
  // into a single <path> (one element instead of hundreds of <line>s).
  function createTriangulationMesh(edges) {
    let d = '';
    for (const e of edges) d += `M${e.x1} ${e.y1}L${e.x2} ${e.y2}`;
    return el('path', { class: 'tc-tri-mesh', d, fill: 'none', 'vector-effect': 'non-scaling-stroke', 'pointer-events': 'none' });
  }

  // Highlight for the auto/manually-detected board outline or an excluded
  // hole/cutout shape, drawn directly (not via buildEntityGroup) so it can
  // use its own distinct styling and sit in world coordinates.
  function createShapeHighlight(shape, cls) {
    const g = el('g', { class: 'tc-shape-highlight ' + cls, 'pointer-events': 'none' });
    if (shape.kind === 'circle') {
      g.appendChild(el('circle', { cx: shape.cx, cy: shape.cy, r: shape.r, fill: 'none', 'vector-effect': 'non-scaling-stroke' }));
    } else {
      const d = polylinePathD(shape.points, true);
      g.appendChild(el('path', { d, fill: 'none', 'vector-effect': 'non-scaling-stroke' }));
    }
    return g;
  }

  // Pan/zoom controller. `worldGroup` is the <g> whose transform this drives.
  function createViewport(svgRoot, worldGroup) {
    let zoom = 1, px = 0, py = 0;

    function apply() {
      worldGroup.setAttribute('transform', `translate(${px} ${py}) scale(${zoom} ${-zoom})`);
    }
    function screenToWorld(sx, sy) {
      return { x: (sx - px) / zoom, y: -(sy - py) / zoom };
    }
    function getLocalPoint(evt) {
      const rect = svgRoot.getBoundingClientRect();
      return { sx: evt.clientX - rect.left, sy: evt.clientY - rect.top };
    }
    function zoomAt(sx, sy, factor) {
      const newZoom = Math.min(20000, Math.max(1e-6, zoom * factor));
      const w = screenToWorld(sx, sy);
      px = sx - newZoom * w.x;
      py = sy + newZoom * w.y;
      zoom = newZoom;
      apply();
    }
    function pan(dx, dy) { px += dx; py += dy; apply(); }
    function fit(bbox, width, height, padding) {
      if (!bbox) { zoom = 1; px = width / 2; py = height / 2; apply(); return; }
      padding = padding == null ? 0.9 : padding;
      const w = Math.max(bbox.maxX - bbox.minX, 1e-6);
      const h = Math.max(bbox.maxY - bbox.minY, 1e-6);
      zoom = Math.min(width / w, height / h) * padding;
      const cx = (bbox.minX + bbox.maxX) / 2, cy = (bbox.minY + bbox.maxY) / 2;
      px = width / 2 - zoom * cx;
      py = height / 2 + zoom * cy;
      apply();
    }
    apply();
    return { zoomAt, pan, fit, screenToWorld, getLocalPoint, get zoom() { return zoom; } };
  }

  return {
    entityBBox, unionBBox, computeEntityCenter, buildEntityGroup, createMarker, createHighlightRing, createViewport, NS,
    heightColor, createHeightmapPoint, createHeightmapCurrentRing, createShapeHighlight, createTriangulationMesh,
  };
})();
