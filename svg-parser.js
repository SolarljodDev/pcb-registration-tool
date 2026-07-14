// SVG -> internal entity model. Bakes ancestor <g transform="..."> chains into
// absolute coordinates so downstream code never has to think about nesting.
// Curves (C/S/Q/T/A) are flattened to polylines; circle/ellipse stay exact.
window.TC = window.TC || {};
TC.svg = (function () {
  const IDENT = { a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 };

  function matMul(A, B) {
    return {
      a: A.a * B.a + A.c * B.b,
      b: A.b * B.a + A.d * B.b,
      c: A.a * B.c + A.c * B.d,
      d: A.b * B.c + A.d * B.d,
      e: A.a * B.e + A.c * B.f + A.e,
      f: A.b * B.e + A.d * B.f + A.f,
    };
  }
  function applyM(m, x, y) { return { x: m.a * x + m.c * y + m.e, y: m.b * x + m.d * y + m.f }; }

  function parseTransformAttr(str) {
    let m = { ...IDENT };
    if (!str) return m;
    const re = /(\w+)\s*\(([^)]*)\)/g;
    let match;
    while ((match = re.exec(str))) {
      const fn = match[1];
      const args = match[2].trim().split(/[\s,]+/).filter(s => s.length).map(Number);
      let local = { ...IDENT };
      if (fn === 'translate') {
        local.e = args[0] || 0; local.f = args[1] || 0;
      } else if (fn === 'scale') {
        local.a = args[0]; local.d = args.length > 1 ? args[1] : args[0];
      } else if (fn === 'rotate') {
        const rad = (args[0] || 0) * Math.PI / 180;
        const cos = Math.cos(rad), sin = Math.sin(rad);
        if (args.length >= 3) {
          const cx = args[1], cy = args[2];
          local = matMul({ a: 1, b: 0, c: 0, d: 1, e: cx, f: cy },
            matMul({ a: cos, b: sin, c: -sin, d: cos, e: 0, f: 0 }, { a: 1, b: 0, c: 0, d: 1, e: -cx, f: -cy }));
        } else {
          local = { a: cos, b: sin, c: -sin, d: cos, e: 0, f: 0 };
        }
      } else if (fn === 'matrix') {
        local = { a: args[0], b: args[1], c: args[2], d: args[3], e: args[4], f: args[5] };
      } else if (fn === 'skewX') {
        local.c = Math.tan((args[0] || 0) * Math.PI / 180);
      } else if (fn === 'skewY') {
        local.b = Math.tan((args[0] || 0) * Math.PI / 180);
      }
      m = matMul(m, local);
    }
    return m;
  }

  function num(el, name, def) {
    const v = el.getAttribute(name);
    return v == null ? def : parseFloat(v);
  }

  // ---- path 'd' parsing ----
  function tokenizePath(d) {
    const tokens = [];
    const re = /([MmLlHhVvCcSsQqTtAaZz])|(-?\d*\.?\d+(?:[eE][-+]?\d+)?)/g;
    let match;
    while ((match = re.exec(d))) {
      if (match[1]) tokens.push(match[1]); else tokens.push(parseFloat(match[2]));
    }
    return tokens;
  }

  function sampleCubic(p0, p1, p2, p3, n, out) {
    for (let i = 1; i <= n; i++) {
      const t = i / n, mt = 1 - t;
      const a = mt * mt * mt, b = 3 * mt * mt * t, c = 3 * mt * t * t, e = t * t * t;
      out.push({ x: a * p0.x + b * p1.x + c * p2.x + e * p3.x, y: a * p0.y + b * p1.y + c * p2.y + e * p3.y });
    }
  }
  function sampleQuadratic(p0, p1, p2, n, out) {
    for (let i = 1; i <= n; i++) {
      const t = i / n, mt = 1 - t;
      const a = mt * mt, b = 2 * mt * t, c = t * t;
      out.push({ x: a * p0.x + b * p1.x + c * p2.x, y: a * p0.y + b * p1.y + c * p2.y });
    }
  }

  // SVG spec Appendix F.6.5 endpoint-to-center arc parametrization.
  function sampleArcSeg(p0, rx, ry, xAxisRotDeg, largeArc, sweep, p1, n, out) {
    if (rx === 0 || ry === 0) { out.push(p1); return; }
    rx = Math.abs(rx); ry = Math.abs(ry);
    const phi = xAxisRotDeg * Math.PI / 180;
    const cosPhi = Math.cos(phi), sinPhi = Math.sin(phi);
    const dx2 = (p0.x - p1.x) / 2, dy2 = (p0.y - p1.y) / 2;
    const x1p = cosPhi * dx2 + sinPhi * dy2;
    const y1p = -sinPhi * dx2 + cosPhi * dy2;
    let rxSq = rx * rx, rySq = ry * ry;
    const x1pSq = x1p * x1p, y1pSq = y1p * y1p;
    const lam = x1pSq / rxSq + y1pSq / rySq;
    if (lam > 1) { const s = Math.sqrt(lam); rx *= s; ry *= s; rxSq = rx * rx; rySq = ry * ry; }
    const sign = (largeArc !== sweep) ? 1 : -1;
    const num = Math.max(0, rxSq * rySq - rxSq * y1pSq - rySq * x1pSq);
    const den = rxSq * y1pSq + rySq * x1pSq;
    const co = den < 1e-12 ? 0 : sign * Math.sqrt(num / den);
    const cxp = co * (rx * y1p) / ry;
    const cyp = co * (-ry * x1p) / rx;
    const cx = cosPhi * cxp - sinPhi * cyp + (p0.x + p1.x) / 2;
    const cy = sinPhi * cxp + cosPhi * cyp + (p0.y + p1.y) / 2;
    function angle(ux, uy, vx, vy) {
      const dot = ux * vx + uy * vy;
      const len = Math.sqrt((ux * ux + uy * uy) * (vx * vx + vy * vy));
      let a = Math.acos(Math.min(1, Math.max(-1, dot / len)));
      if (ux * vy - uy * vx < 0) a = -a;
      return a;
    }
    const startAngle = angle(1, 0, (x1p - cxp) / rx, (y1p - cyp) / ry);
    let delta = angle((x1p - cxp) / rx, (y1p - cyp) / ry, (-x1p - cxp) / rx, (-y1p - cyp) / ry);
    if (!sweep && delta > 0) delta -= Math.PI * 2;
    if (sweep && delta < 0) delta += Math.PI * 2;
    const steps = Math.max(2, Math.ceil(n * Math.abs(delta) / (Math.PI * 2)));
    for (let i = 1; i <= steps; i++) {
      const a = startAngle + delta * i / steps;
      const ex = rx * Math.cos(a), ey = ry * Math.sin(a);
      out.push({ x: cosPhi * ex - sinPhi * ey + cx, y: sinPhi * ex + cosPhi * ey + cy });
    }
  }

  function parsePathD(d) {
    const tokens = tokenizePath(d);
    const subpaths = [];
    let cur = null, cx = 0, cy = 0, startX = 0, startY = 0;
    let lastCmd = '', lastCtrl = null;
    let i = 0;
    function readNums(count) {
      const arr = [];
      for (let k = 0; k < count; k++) arr.push(tokens[i++]);
      return arr;
    }
    while (i < tokens.length) {
      let cmd = tokens[i];
      if (typeof cmd === 'string') { i++; } else { cmd = lastCmd; }
      const rel = cmd === cmd.toLowerCase();
      const C = cmd.toUpperCase();
      if (C === 'M') {
        const [x, y] = readNums(2);
        cx = rel ? cx + x : x; cy = rel ? cy + y : y;
        startX = cx; startY = cy;
        cur = { points: [{ x: cx, y: cy }], closed: false };
        subpaths.push(cur);
        lastCmd = rel ? 'l' : 'L';
      } else if (C === 'L') {
        const [x, y] = readNums(2);
        cx = rel ? cx + x : x; cy = rel ? cy + y : y;
        cur.points.push({ x: cx, y: cy });
        lastCmd = cmd;
      } else if (C === 'H') {
        const [x] = readNums(1);
        cx = rel ? cx + x : x;
        cur.points.push({ x: cx, y: cy });
        lastCmd = cmd;
      } else if (C === 'V') {
        const [y] = readNums(1);
        cy = rel ? cy + y : y;
        cur.points.push({ x: cx, y: cy });
        lastCmd = cmd;
      } else if (C === 'C') {
        const [x1, y1, x2, y2, x, y] = readNums(6);
        const p0 = { x: cx, y: cy };
        const p1 = rel ? { x: cx + x1, y: cy + y1 } : { x: x1, y: y1 };
        const p2 = rel ? { x: cx + x2, y: cy + y2 } : { x: x2, y: y2 };
        const p3 = rel ? { x: cx + x, y: cy + y } : { x, y };
        sampleCubic(p0, p1, p2, p3, 20, cur.points);
        cx = p3.x; cy = p3.y; lastCtrl = p2; lastCmd = cmd;
      } else if (C === 'S') {
        const [x2, y2, x, y] = readNums(4);
        const p0 = { x: cx, y: cy };
        const p1 = lastCtrl ? { x: 2 * cx - lastCtrl.x, y: 2 * cy - lastCtrl.y } : p0;
        const p2 = rel ? { x: cx + x2, y: cy + y2 } : { x: x2, y: y2 };
        const p3 = rel ? { x: cx + x, y: cy + y } : { x, y };
        sampleCubic(p0, p1, p2, p3, 20, cur.points);
        cx = p3.x; cy = p3.y; lastCtrl = p2; lastCmd = cmd;
      } else if (C === 'Q') {
        const [x1, y1, x, y] = readNums(4);
        const p0 = { x: cx, y: cy };
        const p1 = rel ? { x: cx + x1, y: cy + y1 } : { x: x1, y: y1 };
        const p2 = rel ? { x: cx + x, y: cy + y } : { x, y };
        sampleQuadratic(p0, p1, p2, 16, cur.points);
        cx = p2.x; cy = p2.y; lastCtrl = p1; lastCmd = cmd;
      } else if (C === 'T') {
        const [x, y] = readNums(2);
        const p0 = { x: cx, y: cy };
        const p1 = lastCtrl ? { x: 2 * cx - lastCtrl.x, y: 2 * cy - lastCtrl.y } : p0;
        const p2 = rel ? { x: cx + x, y: cy + y } : { x, y };
        sampleQuadratic(p0, p1, p2, 16, cur.points);
        cx = p2.x; cy = p2.y; lastCtrl = p1; lastCmd = cmd;
      } else if (C === 'A') {
        const [rx, ry, rot, laf, sf, x, y] = readNums(7);
        const p0 = { x: cx, y: cy };
        const p1 = rel ? { x: cx + x, y: cy + y } : { x, y };
        sampleArcSeg(p0, rx, ry, rot, !!laf, !!sf, p1, 48, cur.points);
        cx = p1.x; cy = p1.y; lastCmd = cmd; lastCtrl = null;
      } else if (C === 'Z') {
        cx = startX; cy = startY;
        if (cur) cur.closed = true;
        lastCmd = cmd;
      } else {
        break; // unsupported command - stop parsing this path gracefully
      }
      if (C !== 'C' && C !== 'S' && C !== 'Q' && C !== 'T') lastCtrl = null;
    }
    return subpaths;
  }

  // Compose an SVG-space matrix with a circle's own (rx,ry) scaling and produce
  // either a 'circle' or 'ellipse' internal entity (reuses TC.geo's SVD logic).
  function ellipseEntity(m, cx, cy, rx, ry, layer, id) {
    const t = { a: m.a * rx, b: m.c * ry, c: m.b * rx, d: m.d * ry, tx: 0, ty: 0 };
    const center = applyM(m, cx, cy);
    const full = { a: t.a, b: t.b, c: t.c, d: t.d, tx: center.x, ty: center.y };
    const res = TC.geo.transformCircle(full, 0, 0, 1);
    if (res.type === 'circle') return { id, type: 'circle', layer, cx: res.cx, cy: res.cy, r: res.r };
    return { id, type: 'ellipse', layer, cx: res.cx, cy: res.cy, majorX: res.majorX, majorY: res.majorY, ratio: res.ratio, startParam: 0, endParam: Math.PI * 2 };
  }

  function parse(text) {
    const doc = new DOMParser().parseFromString(text, 'image/svg+xml');
    const perr = doc.querySelector('parsererror');
    if (perr) throw new Error('Не удалось разобрать SVG: ' + perr.textContent.slice(0, 200));
    const root = doc.documentElement;
    const entities = [];
    let id = 1;

    function walk(el, parentM) {
      const localM = parseTransformAttr(el.getAttribute('transform'));
      const m = matMul(parentM, localM);
      const tag = el.tagName.toLowerCase();
      const layer = el.getAttribute('data-layer') || el.closest('[id]')?.id || '0';

      if (tag === 'line') {
        const p1 = applyM(m, num(el, 'x1', 0), num(el, 'y1', 0));
        const p2 = applyM(m, num(el, 'x2', 0), num(el, 'y2', 0));
        entities.push({ id: id++, type: 'line', layer, x1: p1.x, y1: p1.y, x2: p2.x, y2: p2.y });
      } else if (tag === 'circle') {
        entities.push(ellipseEntity(m, num(el, 'cx', 0), num(el, 'cy', 0), num(el, 'r', 0), num(el, 'r', 0), layer, id++));
      } else if (tag === 'ellipse') {
        entities.push(ellipseEntity(m, num(el, 'cx', 0), num(el, 'cy', 0), num(el, 'rx', 0), num(el, 'ry', 0), layer, id++));
      } else if (tag === 'rect') {
        const x = num(el, 'x', 0), y = num(el, 'y', 0), w = num(el, 'width', 0), h = num(el, 'height', 0);
        const pts = [[x, y], [x + w, y], [x + w, y + h], [x, y + h]].map(([px, py]) => applyM(m, px, py));
        entities.push({ id: id++, type: 'polyline', layer, closed: true, points: pts.map(p => ({ x: p.x, y: p.y, bulge: 0 })) });
      } else if (tag === 'polyline' || tag === 'polygon') {
        const raw = (el.getAttribute('points') || '').trim().split(/[\s,]+/).map(Number);
        const pts = [];
        for (let k = 0; k + 1 < raw.length; k += 2) pts.push(applyM(m, raw[k], raw[k + 1]));
        entities.push({ id: id++, type: 'polyline', layer, closed: tag === 'polygon', points: pts.map(p => ({ x: p.x, y: p.y, bulge: 0 })) });
      } else if (tag === 'path') {
        const d = el.getAttribute('d') || '';
        let subpaths = [];
        try { subpaths = parsePathD(d); } catch (e) { subpaths = []; }
        for (const sp of subpaths) {
          if (sp.points.length < 2) continue;
          const pts = sp.points.map(p => applyM(m, p.x, p.y));
          entities.push({ id: id++, type: 'polyline', layer, closed: sp.closed, points: pts.map(p => ({ x: p.x, y: p.y, bulge: 0 })) });
        }
      }
      for (const child of el.children) walk(child, m);
    }

    // account for viewBox -> just walk from root with identity; coordinates stay in user units
    walk(root, IDENT);
    return entities;
  }

  return { parse };
})();
