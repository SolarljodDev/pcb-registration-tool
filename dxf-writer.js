// Writes a minimal but valid ASCII DXF (AC1015 / DXF2000) file from the internal entity model.
window.TC = window.TC || {};
TC.dxfWriter = (function () {
  function deg(rad) { return rad * 180 / Math.PI; }

  function line(buf, code, value) { buf.push(String(code), String(value)); }

  function writeEntity(buf, e) {
    const layer = e.layer || '0';
    if (e.type === 'circle') {
      line(buf, 0, 'CIRCLE'); line(buf, 8, layer);
      line(buf, 10, e.cx); line(buf, 20, e.cy); line(buf, 30, 0);
      line(buf, 40, e.r);
    } else if (e.type === 'arc') {
      line(buf, 0, 'ARC'); line(buf, 8, layer);
      line(buf, 10, e.cx); line(buf, 20, e.cy); line(buf, 30, 0);
      line(buf, 40, e.r);
      line(buf, 50, deg(e.startAngle)); line(buf, 51, deg(e.endAngle));
    } else if (e.type === 'line') {
      line(buf, 0, 'LINE'); line(buf, 8, layer);
      line(buf, 10, e.x1); line(buf, 20, e.y1); line(buf, 30, 0);
      line(buf, 11, e.x2); line(buf, 21, e.y2); line(buf, 31, 0);
    } else if (e.type === 'point') {
      line(buf, 0, 'POINT'); line(buf, 8, layer);
      line(buf, 10, e.x); line(buf, 20, e.y); line(buf, 30, 0);
    } else if (e.type === 'ellipse' || e.type === 'ellipseArc') {
      line(buf, 0, 'ELLIPSE'); line(buf, 8, layer);
      line(buf, 10, e.cx); line(buf, 20, e.cy); line(buf, 30, 0);
      line(buf, 11, e.majorX); line(buf, 21, e.majorY); line(buf, 31, 0);
      line(buf, 40, e.ratio);
      line(buf, 41, e.startParam == null ? 0 : e.startParam);
      line(buf, 42, e.endParam == null ? Math.PI * 2 : e.endParam);
    } else if (e.type === 'polyline') {
      line(buf, 0, 'LWPOLYLINE'); line(buf, 8, layer);
      line(buf, 90, e.points.length);
      line(buf, 70, e.closed ? 1 : 0);
      for (const p of e.points) {
        line(buf, 10, p.x); line(buf, 20, p.y);
        if (p.bulge) line(buf, 42, p.bulge);
      }
    }
  }

  function generate(entities, opts) {
    opts = opts || {};
    const layers = Array.from(new Set(['0', ...entities.map(e => e.layer || '0')]));
    const buf = [];
    line(buf, 0, 'SECTION'); line(buf, 2, 'HEADER');
    line(buf, 9, '$ACADVER'); line(buf, 1, 'AC1015');
    line(buf, 0, 'ENDSEC');

    line(buf, 0, 'SECTION'); line(buf, 2, 'TABLES');
    line(buf, 0, 'TABLE'); line(buf, 2, 'LAYER'); line(buf, 70, layers.length);
    for (const ln of layers) {
      line(buf, 0, 'LAYER'); line(buf, 2, ln); line(buf, 70, 0); line(buf, 62, 7); line(buf, 6, 'CONTINUOUS');
    }
    line(buf, 0, 'ENDTABLE');
    line(buf, 0, 'ENDSEC');

    line(buf, 0, 'SECTION'); line(buf, 2, 'ENTITIES');
    for (const e of entities) writeEntity(buf, e);
    line(buf, 0, 'ENDSEC');
    line(buf, 0, 'EOF');

    return buf.join('\n') + '\n';
  }

  function download(entities, filename) {
    const text = generate(entities);
    const blob = new Blob([text], { type: 'application/dxf' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename || 'layer2_transformed.dxf';
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  return { generate, download };
})();
