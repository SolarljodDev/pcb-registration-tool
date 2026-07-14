// Regenerates a G-code file with an affine transform applied to every XY
// coordinate (rapids, feeds, canned drill cycles, arc endpoints/centers),
// while leaving every other word (F, S, M, T, Z, comments, ...) byte-identical.
//
// Arcs (G2/G3): if the transform is a similarity (uniform scale + rotation,
// the common case for correcting a flipped/rotated/shifted board) the arc
// stays a true arc - center, radius and direction are recomputed exactly.
// If the transform has shear/non-uniform scale (curvature/skew compensation),
// a circular arc's image is an ellipse, which G-code cannot express - that
// single G2/G3 line is replaced by a short run of G1 segments that trace the
// exact transformed path (same approach the DXF exporter uses for bulge arcs).
window.TC = window.TC || {};
TC.gcodeWriter = (function () {
  const MOTION_G = new Set([0, 1, 2, 3, 80, 81, 82, 83]);

  function fmt(v) {
    let r = Math.round(v * 1e6) / 1e6;
    if (Object.is(r, -0)) r = 0;
    return String(r);
  }

  // Rebuilds one line's code text with X/Y/I/J set to new values (existing
  // words are edited in place, missing ones appended), optionally forcing the
  // modal motion word (G1/G2/G3) and dropping stale words (e.g. I/J once an
  // arc has been flattened to a line). The original comment is preserved.
  function buildLine(rec, opts) {
    const { code, comment } = TC.gcode.splitComment(rec.raw);
    const provided = {};
    for (const k of ['X', 'Y', 'I', 'J']) if (opts[k] != null) provided[k] = opts[k];
    const dropLetters = opts.dropLetters || [];
    const handled = new Set();
    const edits = [];
    let gWord = null;
    for (const w of rec.words) {
      if (w.letter === 'G' && MOTION_G.has(w.value) && opts.forceG != null) {
        gWord = w;
      } else if (Object.prototype.hasOwnProperty.call(provided, w.letter)) {
        edits.push({ start: w.start, end: w.end, text: w.letter + fmt(provided[w.letter]) });
        handled.add(w.letter);
      } else if (dropLetters.includes(w.letter)) {
        edits.push({ start: w.start, end: w.end, text: '' });
      }
    }
    if (gWord) edits.push({ start: gWord.start, end: gWord.end, text: 'G' + opts.forceG });
    edits.sort((a, b) => b.start - a.start);
    let out = code;
    for (const e of edits) out = out.slice(0, e.start) + e.text + out.slice(e.end);

    const extras = [];
    if (opts.forceG != null && !gWord) extras.push('G' + opts.forceG);
    for (const k of Object.keys(provided)) if (!handled.has(k)) extras.push(k + fmt(provided[k]));
    out = out.replace(/\s{2,}/g, ' ').trim();
    if (extras.length) out = out + (out.length ? ' ' : '') + extras.join(' ');

    return comment ? (out + (out.length ? ' ' : '') + comment) : out;
  }

  // Transforms one G2/G3 segment (start S, end E, center C, radius r, ccw flag).
  // Returns either an exact {kind:'arc', S,E,C,r,ccw} or, under shear/non-
  // uniform scale, {kind:'flatten', points:[...]} tracing the true image curve.
  function transformArcSeg(t, S, E, C, r, ccw) {
    const svd = TC.geo.svd2x2(t.a, t.b, t.c, t.d);
    const isSimilarity = svd.s1 < 1e-9 ? true : Math.abs(svd.s1 - svd.s2) / svd.s1 < 0.002;
    const det = t.a * t.d - t.b * t.c;
    if (isSimilarity) {
      const Sp = TC.geo.transformPoint(t, S.x, S.y);
      const Ep = TC.geo.transformPoint(t, E.x, E.y);
      const Cp = TC.geo.transformPoint(t, C.x, C.y);
      return { kind: 'arc', S: Sp, E: Ep, C: Cp, r: r * svd.s1, ccw: det < 0 ? !ccw : ccw };
    }
    const isFull = Math.hypot(E.x - S.x, E.y - S.y) < 1e-6 * Math.max(1, r);
    const a0 = Math.atan2(S.y - C.y, S.x - C.x);
    let a1;
    if (isFull) {
      a1 = a0 + (ccw ? 1 : -1) * Math.PI * 2;
    } else {
      a1 = Math.atan2(E.y - C.y, E.x - C.x);
      if (ccw) { while (a1 <= a0) a1 += Math.PI * 2; }
      else { while (a1 >= a0) a1 -= Math.PI * 2; }
    }
    const sweepDeg = Math.abs(a1 - a0) * 180 / Math.PI;
    const segs = Math.max(3, Math.ceil(sweepDeg / 6));
    const points = [];
    for (let k = 1; k <= segs; k++) {
      const ang = a0 + (a1 - a0) * (k / segs);
      const px = C.x + r * Math.cos(ang), py = C.y + r * Math.sin(ang);
      points.push(TC.geo.transformPoint(t, px, py));
    }
    return { kind: 'flatten', points };
  }

  function generate(program, t) {
    if (!t) return program.rawText;
    const out = [];
    for (const rec of program.lines) {
      if (!rec.hasXY) { out.push(rec.raw); continue; }
      if (rec.arc && rec.arc.r > 1e-9) {
        const S = { x: rec.startX, y: rec.startY }, E = { x: rec.endX, y: rec.endY }, C = { x: rec.arc.cx, y: rec.arc.cy };
        const res = transformArcSeg(t, S, E, C, rec.arc.r, rec.arc.ccw);
        if (res.kind === 'arc') {
          const newI = res.C.x - res.S.x, newJ = res.C.y - res.S.y;
          out.push(buildLine(rec, { X: res.E.x, Y: res.E.y, I: newI, J: newJ, forceG: res.ccw ? 3 : 2 }));
        } else {
          const synth = [];
          res.points.forEach((p, k) => {
            if (k === 0) synth.push(buildLine(rec, { X: p.x, Y: p.y, forceG: 1, dropLetters: ['I', 'J'] }));
            else synth.push(`G1 X${fmt(p.x)} Y${fmt(p.y)}`);
          });
          out.push(synth.join('\n'));
        }
      } else {
        const Ep = TC.geo.transformPoint(t, rec.endX, rec.endY);
        out.push(buildLine(rec, { X: Ep.x, Y: Ep.y }));
      }
    }
    return out.join('\n') + '\n';
  }

  function download(text, filename) {
    const blob = new Blob([text], { type: 'text/plain' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename || 'layer2_transformed.nc';
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  return { generate, download };
})();
