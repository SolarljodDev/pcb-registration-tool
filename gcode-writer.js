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
    for (const k of ['X', 'Y', 'Z', 'I', 'J']) if (opts[k] != null) provided[k] = opts[k];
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

  // Angle span of an arc segment (start->end, CCW/CW per `ccw`) in its own
  // (untransformed) plane - same computation transformArcSeg uses internally
  // for its "flatten" case, needed here again because height-map mode always
  // flattens (a true G2/G3 has no interior points to attach Z corrections to).
  function arcAngleSpan(S, E, C, r, ccw) {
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
    return { a0, a1 };
  }

  // `heightmap`, when given, is { interpolate(x,y) -> zDelta, maxSegmentLength }.
  // It adds a Z correction on top of the (optional) XY affine transform `t`,
  // splitting cutting moves into short sub-segments so the compensation
  // actually follows the measured surface instead of only landing at
  // existing vertices (same idea ioSender's own height-map apply uses).
  function generate(program, t, heightmap) {
    if (!t && !heightmap) return program.rawText;
    const out = [];
    const tp = (x, y) => t ? TC.geo.transformPoint(t, x, y) : { x, y };

    for (const rec of program.lines) {
      if (!rec.hasXY) {
        if (heightmap && rec.words.some(w => w.letter === 'Z')) {
          const p = tp(rec.startX, rec.startY);
          const z = rec.endZ + heightmap.interpolate(p.x, p.y);
          out.push(buildLine(rec, { Z: z }));
        } else {
          out.push(rec.raw);
        }
        continue;
      }

      if (rec.arc && rec.arc.r > 1e-9) {
        const S = { x: rec.startX, y: rec.startY }, E = { x: rec.endX, y: rec.endY }, C = { x: rec.arc.cx, y: rec.arc.cy };
        if (!heightmap) {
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
          // Height-map mode always flattens the arc (even a pure similarity
          // transform keeps it a true G2/G3, which can't carry per-point Z).
          const { a0, a1 } = arcAngleSpan(S, E, C, rec.arc.r, rec.arc.ccw);
          const arcLen = Math.abs(a1 - a0) * rec.arc.r;
          const segs = Math.max(3, Math.ceil(arcLen / heightmap.maxSegmentLength));
          const synth = [];
          for (let k = 1; k <= segs; k++) {
            const ang = a0 + (a1 - a0) * (k / segs);
            const px = C.x + rec.arc.r * Math.cos(ang), py = C.y + rec.arc.r * Math.sin(ang);
            const p = tp(px, py);
            const zBase = rec.startZ + (rec.endZ - rec.startZ) * (k / segs);
            const z = zBase + heightmap.interpolate(p.x, p.y);
            if (k === 1) synth.push(buildLine(rec, { X: p.x, Y: p.y, Z: z, forceG: 1, dropLetters: ['I', 'J'] }));
            else synth.push(`G1 X${fmt(p.x)} Y${fmt(p.y)} Z${fmt(z)}`);
          }
          out.push(synth.join('\n'));
        }
        continue;
      }

      if (!heightmap) {
        const Ep = tp(rec.endX, rec.endY);
        out.push(buildLine(rec, { X: Ep.x, Y: Ep.y }));
        continue;
      }

      // Plain G0/G1 or a canned drill cycle (G81/82/83), with height-map
      // compensation. A canned cycle has no continuous horizontal cut - it's
      // a single target XY - so it gets one point-compensation, not a split.
      const Ep = tp(rec.endX, rec.endY);
      const isCanned = rec.effMotion === 81 || rec.effMotion === 82 || rec.effMotion === 83;
      if (isCanned) {
        const z = rec.endZ + heightmap.interpolate(Ep.x, Ep.y);
        out.push(buildLine(rec, { X: Ep.x, Y: Ep.y, Z: z }));
        continue;
      }
      const Sp = tp(rec.startX, rec.startY);
      const dist = Math.hypot(Ep.x - Sp.x, Ep.y - Sp.y);
      const segs = Math.max(1, Math.ceil(dist / heightmap.maxSegmentLength));
      const synth = [];
      for (let k = 1; k <= segs; k++) {
        const r = k / segs;
        const x = Sp.x + (Ep.x - Sp.x) * r, y = Sp.y + (Ep.y - Sp.y) * r;
        const zBase = rec.startZ + (rec.endZ - rec.startZ) * r;
        const z = zBase + heightmap.interpolate(x, y);
        if (k === 1) synth.push(buildLine(rec, { X: x, Y: y, Z: z }));
        else synth.push(`${rec.effMotion === 0 ? 'G0' : 'G1'} X${fmt(x)} Y${fmt(y)} Z${fmt(z)}`);
      }
      out.push(synth.join('\n'));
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
