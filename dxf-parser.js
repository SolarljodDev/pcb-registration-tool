// Minimal ASCII DXF reader -> internal entity model. No external dependencies.
// Supported entities: LINE, CIRCLE, ARC, LWPOLYLINE, POLYLINE/VERTEX/SEQEND, ELLIPSE, POINT.
// INSERT/BLOCK expansion is not supported.
window.TC = window.TC || {};
TC.dxf = (function () {

  function parse(text) {
    const lines = text.split(/\r\n|\r|\n/);
    const pairs = [];
    for (let i = 0; i + 1 < lines.length; i += 2) {
      const code = parseInt(lines[i].trim(), 10);
      const value = lines[i + 1];
      if (Number.isNaN(code)) continue;
      pairs.push([code, value.trim()]);
    }

    const entities = [];
    let inEntities = false;
    let cur = null; // current entity being built
    let curVerts = null; // for POLYLINE (old style) vertex accumulation
    let pendingBulge = 0;

    function flush() {
      if (cur) {
        finalizeEntity(cur);
        if (cur.type) entities.push(cur);
      }
      cur = null;
      pendingBulge = 0;
    }

    function finalizeEntity(e) {
      if (e.type === 'LWPOLYLINE') {
        e.points = e._pts || [];
        e.closed = !!(e._flag & 1);
        delete e._pts; delete e._flag;
      }
    }

    let i = 0;
    let polylineStack = null; // {entity, verts}
    for (i = 0; i < pairs.length; i++) {
      const [code, value] = pairs[i];
      if (code === 0) {
        if (value === 'SECTION') { continue; }
        if (value === 'ENDSEC') { inEntities = false; flush(); continue; }
        if (value === 'EOF') { flush(); break; }
        if (value === 'VERTEX' && polylineStack) {
          polylineStack.curVertex = { x: 0, y: 0, bulge: 0 };
          polylineStack.verts.push(polylineStack.curVertex);
          continue;
        }
        if (value === 'SEQEND' && polylineStack) {
          polylineStack.entity.points = polylineStack.verts;
          entities.push(polylineStack.entity);
          polylineStack = null;
          continue;
        }
        // starting a new entity - flush any pending simple entity
        flush();
        if (!inEntities) {
          // detect ENTITIES section start via code 2 lookahead is handled below
        }
        if (value === 'POLYLINE') {
          const e = { type: 'POLYLINE', layer: '0', closed: false };
          polylineStack = { entity: e, verts: [] };
          cur = null;
        } else if (['LINE', 'CIRCLE', 'ARC', 'LWPOLYLINE', 'ELLIPSE', 'POINT'].includes(value)) {
          cur = { type: value, layer: '0' };
          if (value === 'LWPOLYLINE') { cur._pts = []; cur._flag = 0; }
        } else {
          cur = { type: null };
        }
        continue;
      }
      if (code === 2 && !inEntities) {
        if (value === 'ENTITIES') inEntities = true;
        continue;
      }
      if (polylineStack) {
        const e = polylineStack.entity;
        if (code === 8) e.layer = value;
        else if (code === 70) e.closed = !!(parseInt(value, 10) & 1);
        else if (polylineStack.curVertex) {
          const v = polylineStack.curVertex;
          if (code === 10) v.x = parseFloat(value);
          else if (code === 20) v.y = parseFloat(value);
          else if (code === 42) v.bulge = parseFloat(value);
        }
        continue;
      }
      if (!cur) continue;
      switch (cur.type) {
        case 'LINE':
          if (code === 8) cur.layer = value;
          else if (code === 10) cur.x1 = parseFloat(value);
          else if (code === 20) cur.y1 = parseFloat(value);
          else if (code === 11) cur.x2 = parseFloat(value);
          else if (code === 21) cur.y2 = parseFloat(value);
          break;
        case 'CIRCLE':
          if (code === 8) cur.layer = value;
          else if (code === 10) cur.cx = parseFloat(value);
          else if (code === 20) cur.cy = parseFloat(value);
          else if (code === 40) cur.r = parseFloat(value);
          break;
        case 'ARC':
          if (code === 8) cur.layer = value;
          else if (code === 10) cur.cx = parseFloat(value);
          else if (code === 20) cur.cy = parseFloat(value);
          else if (code === 40) cur.r = parseFloat(value);
          else if (code === 50) cur.startAngle = parseFloat(value) * Math.PI / 180;
          else if (code === 51) cur.endAngle = parseFloat(value) * Math.PI / 180;
          break;
        case 'ELLIPSE':
          if (code === 8) cur.layer = value;
          else if (code === 10) cur.cx = parseFloat(value);
          else if (code === 20) cur.cy = parseFloat(value);
          else if (code === 11) cur.majorX = parseFloat(value);
          else if (code === 21) cur.majorY = parseFloat(value);
          else if (code === 40) cur.ratio = parseFloat(value);
          else if (code === 41) cur.startParam = parseFloat(value);
          else if (code === 42) cur.endParam = parseFloat(value);
          break;
        case 'POINT':
          if (code === 8) cur.layer = value;
          else if (code === 10) cur.x = parseFloat(value);
          else if (code === 20) cur.y = parseFloat(value);
          break;
        case 'LWPOLYLINE':
          if (code === 8) cur.layer = value;
          else if (code === 70) cur._flag = parseInt(value, 10);
          else if (code === 10) { cur._pts.push({ x: parseFloat(value), y: 0, bulge: 0 }); }
          else if (code === 20) { const p = cur._pts[cur._pts.length - 1]; if (p) p.y = parseFloat(value); }
          else if (code === 42) { const p = cur._pts[cur._pts.length - 1]; if (p) p.bulge = parseFloat(value); }
          break;
        default:
          break;
      }
    }
    flush();
    if (polylineStack) {
      polylineStack.entity.points = polylineStack.verts;
      entities.push(polylineStack.entity);
    }

    return normalize(entities);
  }

  // Convert raw parsed entities into the shared internal model used by the renderer/exporter.
  function normalize(raw) {
    const out = [];
    let id = 1;
    for (const e of raw) {
      const layer = e.layer || '0';
      if (e.type === 'LINE' && isFinite(e.x1)) {
        out.push({ id: id++, type: 'line', layer, x1: e.x1, y1: e.y1, x2: e.x2, y2: e.y2 });
      } else if (e.type === 'CIRCLE' && isFinite(e.cx)) {
        out.push({ id: id++, type: 'circle', layer, cx: e.cx, cy: e.cy, r: e.r });
      } else if (e.type === 'ARC' && isFinite(e.cx)) {
        out.push({ id: id++, type: 'arc', layer, cx: e.cx, cy: e.cy, r: e.r, startAngle: e.startAngle || 0, endAngle: e.endAngle || 0 });
      } else if (e.type === 'ELLIPSE' && isFinite(e.cx)) {
        out.push({
          id: id++, type: 'ellipse', layer, cx: e.cx, cy: e.cy,
          majorX: e.majorX || 0, majorY: e.majorY || 0, ratio: e.ratio == null ? 1 : e.ratio,
          startParam: e.startParam == null ? 0 : e.startParam,
          endParam: e.endParam == null ? Math.PI * 2 : e.endParam,
        });
      } else if (e.type === 'POINT' && isFinite(e.x)) {
        out.push({ id: id++, type: 'point', layer, x: e.x, y: e.y });
      } else if ((e.type === 'LWPOLYLINE' || e.type === 'POLYLINE') && e.points && e.points.length) {
        out.push({ id: id++, type: 'polyline', layer, closed: !!e.closed, points: e.points.map(p => ({ x: p.x, y: p.y, bulge: p.bulge || 0 })) });
      }
    }
    return out;
  }

  return { parse };
})();
