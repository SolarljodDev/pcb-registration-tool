// Height-map probing: contour/hole detection, scan-grid generation in the
// board's own (nominal) coordinates, live scanning over TC.serial with a
// "relative hop" probe cycle, scattered-data (IDW) interpolation, and an
// optional ioSender-compatible .map export for reference/viewing.
//
// Deliberately NOT producing a rotated grid file: the .map format (see
// buildMapXml) is a plain axis-aligned rectangle in machine coordinates and
// has no concept of rotation, and ioSender's own bilinear apply crashes on
// unprobed grid cells. So the map that actually matters here is the
// in-browser one: a scattered point cloud of real measurements, IDW-
// interpolated directly against whatever XY the exported G-code visits
// (gcode-writer.js). The grid itself lives in the board's nominal space and
// only gets mapped through the affine transform per point, which is what
// makes the scan follow the board's real (possibly rotated/sheared) footprint
// on the table instead of an axis-aligned machine rectangle.
window.TC = window.TC || {};
TC.heightmap = (function () {

  function fmt(v) {
    let r = Math.round(v * 1e6) / 1e6;
    if (Object.is(r, -0)) r = 0;
    return String(r);
  }

  // ---------------- closed-shape extraction ----------------
  // Returns null if the entity isn't an eligible closed shape (circle, or a
  // closed polyline) - anything else can't bound/exclude a probing area.
  function shapeFromEntity(e) {
    if (e.type === 'circle') {
      return { kind: 'circle', entityId: e.id, cx: e.cx, cy: e.cy, r: e.r, area: Math.PI * e.r * e.r };
    }
    if (e.type === 'polyline' && e.closed) {
      const flat = TC.geo.flattenPolyline(e.points, true);
      const area = Math.abs(TC.geo.polygonArea(flat));
      return { kind: 'polygon', entityId: e.id, points: flat, area };
    }
    return null;
  }

  function getClosedShapes(entities) {
    const shapes = [];
    for (const e of entities) {
      const s = shapeFromEntity(e);
      if (s) shapes.push(s);
    }
    return shapes;
  }

  function autoDetectOutline(entities) {
    const shapes = getClosedShapes(entities);
    if (!shapes.length) return null;
    return shapes.reduce((best, s) => (!best || s.area > best.area) ? s : best, null);
  }

  function autoSelectCircleIds(entities, excludeEntityId) {
    return entities.filter(e => e.type === 'circle' && e.id !== excludeEntityId).map(e => e.id);
  }

  function shapeBBox(shape) {
    if (shape.kind === 'circle') {
      return { minX: shape.cx - shape.r, minY: shape.cy - shape.r, maxX: shape.cx + shape.r, maxY: shape.cy + shape.r };
    }
    const xs = shape.points.map(p => p.x), ys = shape.points.map(p => p.y);
    return { minX: Math.min(...xs), minY: Math.min(...ys), maxX: Math.max(...xs), maxY: Math.max(...ys) };
  }

  function insideOutline(x, y, outline, margin) {
    if (outline.kind === 'circle') {
      return Math.hypot(x - outline.cx, y - outline.cy) <= outline.r - margin;
    }
    return TC.geo.pointInPolygon(x, y, outline.points) && TC.geo.distToPolygon(x, y, outline.points) >= margin;
  }

  function excludedByHole(x, y, hole, margin) {
    if (hole.kind === 'circle') {
      return Math.hypot(x - hole.cx, y - hole.cy) <= hole.r + margin;
    }
    if (TC.geo.pointInPolygon(x, y, hole.points)) return true;
    return TC.geo.distToPolygon(x, y, hole.points) <= margin;
  }

  // ---------------- grid generation (nominal/board coordinates) ----------------
  // Mirrors ioSender's HeightMap.CreateHeightMap: given a desired step, snap
  // the point count up (ceil) and recompute the *actual* step so it divides
  // the bounding box exactly (no leftover partial cell at the edge).
  function planGrid(outline, holes, opts) {
    const bbox = shapeBBox(outline);
    const bboxW = bbox.maxX - bbox.minX, bboxH = bbox.maxY - bbox.minY;
    const stepX = opts.stepX;
    const stepY = opts.lockXY ? opts.stepX : opts.stepY;
    let pointsX = opts.forcePointsX ? Math.max(2, Math.round(opts.forcePointsX)) : Math.max(2, Math.ceil(bboxW / stepX) + 1);
    let pointsY = opts.forcePointsY ? Math.max(2, Math.round(opts.forcePointsY)) : Math.max(2, Math.ceil(bboxH / stepY) + 1);
    const actualStepX = bboxW / (pointsX - 1);
    const actualStepY = bboxH / (pointsY - 1);
    const margin = opts.margin || 0;

    const grid = [];
    for (let i = 0; i < pointsX; i++) {
      const col = [];
      const x = bbox.minX + i * actualStepX;
      for (let j = 0; j < pointsY; j++) {
        const y = bbox.minY + j * actualStepY;
        let included = insideOutline(x, y, outline, margin);
        if (included) {
          for (const h of holes) { if (excludedByHole(x, y, h, margin)) { included = false; break; } }
        }
        col.push({ i, j, x, y, included });
      }
      grid.push(col);
    }
    return {
      minX: bbox.minX, minY: bbox.minY, maxX: bbox.maxX, maxY: bbox.maxY,
      pointsX, pointsY, actualStepX, actualStepY, grid,
    };
  }

  // Snake order (column-major, alternating row direction) - same traversal
  // ioSender uses, to minimize travel. Excluded points are dropped entirely.
  function serpentineOrder(plan) {
    const order = [];
    let dir = 1;
    for (let i = 0; i < plan.pointsX; i++) {
      const col = dir > 0 ? plan.grid[i] : plan.grid[i].slice().reverse();
      for (const pt of col) if (pt.included) order.push(pt);
      dir *= -1;
    }
    return order;
  }

  // ---------------- scattered-data interpolation (IDW) ----------------
  // samples: [{x,y,z}] in real machine coordinates. Never throws/returns
  // undefined, unlike a grid-based bilinear scheme that needs every corner.
  function makeInterpolator(samples, opts) {
    opts = opts || {};
    const k = opts.k || 6, power = opts.power == null ? 2 : opts.power, eps = opts.eps || 1e-6;
    return function interpolateZ(x, y) {
      if (!samples.length) return 0;
      let best = samples[0], bestD = Math.hypot(samples[0].x - x, samples[0].y - y);
      const withDist = new Array(samples.length);
      for (let idx = 0; idx < samples.length; idx++) {
        const s = samples[idx];
        const d = Math.hypot(s.x - x, s.y - y);
        withDist[idx] = { s, d };
        if (d < bestD) { bestD = d; best = s; }
      }
      if (bestD < eps) return best.z;
      withDist.sort((a, b) => a.d - b.d);
      const nearest = withDist.slice(0, Math.min(k, withDist.length));
      let wsum = 0, zsum = 0;
      for (const { s, d } of nearest) { const w = 1 / Math.pow(d, power); wsum += w; zsum += w * s.z; }
      return zsum / wsum;
    };
  }

  // ---------------- live scanning over TC.serial ----------------
  // orderedPoints: nominal-space points from serpentineOrder(). transform:
  // TC.geo affine (nominal -> real machine), or null for identity (layer 1).
  // Point 0 is probed exactly where the machine already is - the caller must
  // have jogged there manually first (shown to the user beforehand); every
  // point after that moves in XY only, at whatever Z the previous retract
  // left the machine at (always safe: it's `hopHeight` above the last touch).
  async function runScan(serial, orderedPoints, transform, params, callbacks) {
    callbacks = callbacks || {};
    if (!orderedPoints.length) throw new Error('Нет ни одной точки для сканирования (все исключены?)');
    const raw = [];
    const total = orderedPoints.length;

    for (let idx = 0; idx < orderedPoints.length; idx++) {
      const pt = orderedPoints[idx];
      const m = transform ? TC.geo.transformPoint(transform, pt.x, pt.y) : { x: pt.x, y: pt.y };

      let probeRes;
      if (idx === 0) {
        probeRes = await serial.send(`G91 G38.2 Z-${fmt(params.firstDescent)} F${fmt(params.probeFeed)}`);
        await serial.send('G90');
      } else {
        await serial.send(`G90 G0 X${fmt(m.x)} Y${fmt(m.y)}`);
        if (params.doubleTouch) {
          await serial.send(`G91 G38.2 Z-${fmt(2 * params.hopHeight)} F${fmt(params.probeFeed)}`);
          await serial.send(`G0 Z${fmt(params.hopHeight)}`);
          await serial.send('G90');
        }
        probeRes = await serial.send(`G91 G38.2 Z-${fmt(2 * params.hopHeight)} F${fmt(params.probeFeed)}`);
        await serial.send('G90');
      }

      if (!probeRes.probe || !probeRes.probe.success) {
        throw new Error(`Щуп не сработал на точке ${idx + 1}/${total} (nom. X${fmt(pt.x)} Y${fmt(pt.y)}) - скан остановлен`);
      }

      raw.push({ x: probeRes.probe.x, y: probeRes.probe.y, rawZ: probeRes.probe.z, nomX: pt.x, nomY: pt.y });
      callbacks.onProgress && callbacks.onProgress(idx + 1, total, raw[raw.length - 1]);

      // Retract hopHeight above this touch - this is the height the *next*
      // point's XY-only rapid travel happens at, and the search range for
      // its probe is symmetric (+-hopHeight) around this same touch.
      await serial.send(`G91 G1 Z${fmt(params.hopHeight)} F${fmt(params.probeFeed)}`);
      await serial.send('G90');
    }

    const z0 = raw[0].rawZ;
    const samples = raw.map(s => ({ x: s.x, y: s.y, z: s.rawZ - z0, nomX: s.nomX, nomY: s.nomY }));
    return samples;
  }

  // ---------------- optional .map export (viewing only - see file header) ----------------
  // Builds an axis-aligned rectangular resampling in *real* machine space
  // (bbox of the transformed samples), filling every cell via IDW so
  // ioSender's null-unsafe bilinear apply never sees a gap. This is an
  // approximation when the transform has rotation/shear - the actual
  // in-browser export path (gcode-writer.js) does not go through this.
  function buildMapXml(samples, sizeX, sizeY) {
    if (!samples.length) throw new Error('Нет измерений для экспорта');
    const xs = samples.map(s => s.x), ys = samples.map(s => s.y);
    const minX = Math.min(...xs), maxX = Math.max(...xs);
    const minY = Math.min(...ys), maxY = Math.max(...ys);
    const interp = makeInterpolator(samples);
    const lines = [];
    lines.push('<?xml version="1.0" encoding="utf-8"?>');
    lines.push(`<heightmap MinX="${fmt(minX)}" MinY="${fmt(minY)}" MaxX="${fmt(maxX)}" MaxY="${fmt(maxY)}" SizeX="${sizeX}" SizeY="${sizeY}" ZOffset="0">`);
    for (let i = 0; i < sizeX; i++) {
      const x = minX + (sizeX > 1 ? i * (maxX - minX) / (sizeX - 1) : 0);
      for (let j = 0; j < sizeY; j++) {
        const y = minY + (sizeY > 1 ? j * (maxY - minY) / (sizeY - 1) : 0);
        const z = interp(x, y);
        lines.push(`  <point X="${i}" Y="${j}">${z.toFixed(3)}</point>`);
      }
    }
    lines.push('</heightmap>');
    return lines.join('\n') + '\n';
  }

  function downloadMap(text, filename) {
    const blob = new Blob([text], { type: 'application/xml' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename || 'heightmap.map';
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  return {
    shapeFromEntity, getClosedShapes, autoDetectOutline, autoSelectCircleIds,
    shapeBBox, insideOutline, excludedByHole,
    planGrid, serpentineOrder,
    makeInterpolator, runScan,
    buildMapXml, downloadMap,
  };
})();
