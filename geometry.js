// Geometry / linear algebra helpers. Attaches to global TC.geo
window.TC = window.TC || {};
TC.geo = (function () {
  const EPS = 1e-9;

  function hypot(x, y) { return Math.sqrt(x * x + y * y); }

  // Solve a square linear system M*x = rhs via Gaussian elimination with partial pivoting.
  // M is an array of n arrays of n numbers, rhs is an array of n numbers.
  function solveLinearSystem(M, rhs) {
    const n = rhs.length;
    const A = M.map((row, i) => row.slice().concat([rhs[i]]));
    for (let col = 0; col < n; col++) {
      let pivot = col;
      let best = Math.abs(A[col][col]);
      for (let r = col + 1; r < n; r++) {
        if (Math.abs(A[r][col]) > best) { best = Math.abs(A[r][col]); pivot = r; }
      }
      if (best < 1e-12) return null; // singular
      if (pivot !== col) { const tmp = A[col]; A[col] = A[pivot]; A[pivot] = tmp; }
      for (let r = 0; r < n; r++) {
        if (r === col) continue;
        const f = A[r][col] / A[col][col];
        if (f === 0) continue;
        for (let c = col; c <= n; c++) A[r][c] -= f * A[col][c];
      }
    }
    return A.map((row, i) => row[n] / row[i]);
  }

  // points: [{nx,ny,mx,my}] (nominal -> measured). Returns {a,b,c,d,tx,ty} for
  // mx = a*nx + b*ny + tx ; my = c*nx + d*ny + ty
  function fitAffine(points) {
    if (points.length < 3) throw new Error('Нужно минимум 3 реперные точки');
    let Sxx = 0, Sxy = 0, Sx = 0, Syy = 0, Sy = 0, N = points.length;
    let Sx_mx = 0, Sy_mx = 0, S_mx = 0;
    let Sx_my = 0, Sy_my = 0, S_my = 0;
    for (const p of points) {
      Sxx += p.nx * p.nx; Sxy += p.nx * p.ny; Sx += p.nx;
      Syy += p.ny * p.ny; Sy += p.ny;
      Sx_mx += p.nx * p.mx; Sy_mx += p.ny * p.mx; S_mx += p.mx;
      Sx_my += p.nx * p.my; Sy_my += p.ny * p.my; S_my += p.my;
    }
    const M = [
      [Sxx, Sxy, Sx],
      [Sxy, Syy, Sy],
      [Sx, Sy, N],
    ];
    const solX = solveLinearSystem(M, [Sx_mx, Sy_mx, S_mx]);
    const solY = solveLinearSystem(M, [Sx_my, Sy_my, S_my]);
    if (!solX || !solY) throw new Error('Реперные точки лежат на одной прямой — преобразование не определено однозначно');
    const [a, b, tx] = solX;
    const [c, d, ty] = solY;
    const t = { a, b, c, d, tx, ty };
    const residuals = points.map((p, i) => {
      const pr = transformPoint(t, p.nx, p.ny);
      const dx = pr.x - p.mx, dy = pr.y - p.my;
      return { index: i, dx, dy, dist: hypot(dx, dy) };
    });
    const rms = Math.sqrt(residuals.reduce((s, r) => s + r.dist * r.dist, 0) / residuals.length);
    return { t, residuals, rms };
  }

  function identityTransform() { return { a: 1, b: 0, c: 0, d: 1, tx: 0, ty: 0 }; }

  function transformPoint(t, x, y) {
    return { x: t.a * x + t.b * y + t.tx, y: t.c * x + t.d * y + t.ty };
  }

  // Closed-form SVD of a general 2x2 matrix [[a,b],[c,d]] via eigendecomposition of A^T A.
  // Returns { s1, s2, u1, u2, v1, v2, theta, phi } with s1 >= s2 >= 0.
  function svd2x2(a, b, c, d) {
    const p = a * a + c * c;
    const q = a * b + c * d;
    const r = b * b + d * d;
    let v1, v2, lambda1, lambda2;
    if (Math.abs(q) < 1e-12) {
      if (p >= r) { v1 = { x: 1, y: 0 }; lambda1 = p; lambda2 = r; }
      else { v1 = { x: 0, y: 1 }; lambda1 = r; lambda2 = p; }
    } else {
      const mid = (p + r) / 2;
      const diff = (p - r) / 2;
      const rad = Math.sqrt(diff * diff + q * q);
      lambda1 = mid + rad;
      lambda2 = mid - rad;
      let vx = lambda1 - r, vy = q;
      let len = hypot(vx, vy);
      if (len < 1e-12) { vx = q; vy = lambda1 - p; len = hypot(vx, vy); }
      if (len < 1e-12) { v1 = { x: 1, y: 0 }; } else { v1 = { x: vx / len, y: vy / len }; }
    }
    v2 = { x: -v1.y, y: v1.x }; // perpendicular, keeps det(V) = +1
    const s1 = Math.sqrt(Math.max(lambda1, 0));
    const s2 = Math.sqrt(Math.max(lambda2, 0));
    let u1, u2;
    if (s1 > 1e-9) {
      u1 = { x: (a * v1.x + b * v1.y) / s1, y: (c * v1.x + d * v1.y) / s1 };
    } else {
      u1 = { x: 1, y: 0 };
    }
    if (s2 > 1e-9) {
      u2 = { x: (a * v2.x + b * v2.y) / s2, y: (c * v2.x + d * v2.y) / s2 };
    } else {
      u2 = { x: -u1.y, y: u1.x };
    }
    const theta = Math.atan2(u1.y, u1.x);
    const phi = Math.atan2(v1.y, v1.x);
    return { s1, s2, u1, u2, v1, v2, theta, phi };
  }

  // Human-readable decomposition of an affine transform for display.
  function decompose(t, similarityTolRel) {
    const tol = similarityTolRel == null ? 0.002 : similarityTolRel;
    const svd = svd2x2(t.a, t.b, t.c, t.d);
    const det = t.a * t.d - t.b * t.c;
    const isSimilarity = svd.s1 < 1e-9 ? true : (Math.abs(svd.s1 - svd.s2) / svd.s1) < tol;
    const rotationRad = svd.theta - svd.phi;
    return {
      translation: { x: t.tx, y: t.ty },
      scaleMajor: svd.s1,
      scaleMinor: svd.s2,
      ratio: svd.s1 > 1e-9 ? svd.s2 / svd.s1 : 1,
      rotationDeg: rotationRad * 180 / Math.PI,
      majorAxisAngleDeg: svd.theta * 180 / Math.PI,
      isSimilarity,
      isReflection: det < 0,
      svd,
    };
  }

  // The mirror line an orientation-reversing affine reflects about, as
  // { dir, value }: 'x' means the vertical line x = value, 'y' the horizontal
  // line y = value. A point and its image straddle that line, so their midpoint
  // sits on it - `pivot` only seeds that midpoint. An exact reflection gives the
  // same line from any seed, but the residual rotation of a real fit swings the
  // estimate the further out the seed sits, so pass the centroid of the measured
  // points. Returns null when t does not reverse orientation.
  //
  // The direction is picked so the leftover rotation stays under 90 deg (the
  // two choices differ by exactly 180 deg) - a board is never re-clamped upside
  // down. This is an estimate: prefer the axis the CAM actually mirrored the
  // bottom side about, if it is known. See removeReflection.
  function reflectionAxis(t, pivot) {
    if (t.a * t.d - t.b * t.c >= 0) return null;
    const px = pivot && pivot.x != null ? pivot.x : 0;
    const py = pivot && pivot.y != null ? pivot.y : 0;
    const img = transformPoint(t, px, py);
    const dir = (t.d - t.a) < 0 ? 'y' : 'x';
    return { dir, value: dir === 'x' ? (px + img.x) / 2 : (py + img.y) / 2 };
  }

  // Strips the mirror out of an affine fitted on a flipped board, keeping the
  // rotation / stretch / shear / offset part: returns t composed with a mirror
  // about `axis`, which cancels the flip already baked into the geometry.
  //
  // `axis` ({ dir, value }, see reflectionAxis) must be the line the geometry
  // was actually mirrored about, otherwise the result is off by TWICE the
  // distance between the two lines - composing two mirrors about parallel lines
  // is a pure translation. That error is a constant shift over the whole board
  // and is independent of how well the ref points were measured. When `axis` is
  // omitted it is estimated from t itself, which is only as good as the fit.
  function removeReflection(t, pivot, axis) {
    if (t.a * t.d - t.b * t.c >= 0) return { ...t };
    const ax = (axis && (axis.dir === 'x' || axis.dir === 'y') && Number.isFinite(axis.value))
      ? axis : reflectionAxis(t, pivot);
    const k2 = 2 * ax.value;
    // Mirror about x = k: (x,y) -> (k2 - x, y); about y = k: (x,y) -> (x, k2 - y).
    if (ax.dir === 'x') return { a: -t.a, b: t.b, c: -t.c, d: t.d, tx: t.a * k2 + t.tx, ty: t.c * k2 + t.ty };
    return { a: t.a, b: -t.b, c: t.c, d: -t.d, tx: t.b * k2 + t.tx, ty: t.d * k2 + t.ty };
  }

  function polygonArea(points) {
    let a = 0;
    for (let i = 0; i < points.length; i++) {
      const p1 = points[i], p2 = points[(i + 1) % points.length];
      a += p1.x * p2.y - p2.x * p1.y;
    }
    return a / 2;
  }

  // Andrew's monotone chain convex hull. Returns a CCW loop (no repeated
  // closing point) with collinear edge points dropped. Used to synthesize a
  // board outline by "shrink-wrapping" scattered geometry (toolpaths, open
  // polylines) that has no closed shape to auto-detect.
  function convexHull(points) {
    const pts = points
      .slice()
      .sort((p1, p2) => (p1.x - p2.x) || (p1.y - p2.y))
      .filter((p, i, arr) => i === 0 || p.x !== arr[i - 1].x || p.y !== arr[i - 1].y);
    if (pts.length < 3) return pts;

    const cross = (o, a, b) => (a.x - o.x) * (b.y - o.y) - (a.y - o.y) * (b.x - o.x);
    const buildHalf = (arr) => {
      const half = [];
      for (const p of arr) {
        while (half.length >= 2 && cross(half[half.length - 2], half[half.length - 1], p) <= 0) half.pop();
        half.push(p);
      }
      half.pop();
      return half;
    };
    const lower = buildHalf(pts);
    const upper = buildHalf(pts.slice().reverse());
    return lower.concat(upper);
  }

  // Ray-casting point-in-polygon test. `points` is a closed loop (last point
  // does not need to repeat the first - the edge wraps implicitly).
  function pointInPolygon(x, y, points) {
    let inside = false;
    const n = points.length;
    for (let i = 0, j = n - 1; i < n; j = i++) {
      const xi = points[i].x, yi = points[i].y;
      const xj = points[j].x, yj = points[j].y;
      const intersect = ((yi > y) !== (yj > y)) && (x < (xj - xi) * (y - yi) / (yj - yi) + xi);
      if (intersect) inside = !inside;
    }
    return inside;
  }

  function pointSegmentDist(px, py, x1, y1, x2, y2) {
    const dx = x2 - x1, dy = y2 - y1;
    const len2 = dx * dx + dy * dy;
    let t = len2 > 1e-12 ? ((px - x1) * dx + (py - y1) * dy) / len2 : 0;
    t = Math.max(0, Math.min(1, t));
    const cx = x1 + t * dx, cy = y1 + t * dy;
    return hypot(px - cx, py - cy);
  }

  // Shortest distance from (x,y) to any edge of a closed polygon loop -
  // used as a margin/clearance check (independent of inside/outside).
  function distToPolygon(x, y, points) {
    let best = Infinity;
    const n = points.length;
    for (let i = 0; i < n; i++) {
      const j = (i + 1) % n;
      const d = pointSegmentDist(x, y, points[i].x, points[i].y, points[j].x, points[j].y);
      if (d < best) best = d;
    }
    return best;
  }

  function polygonCentroid(points) {
    const area = polygonArea(points);
    if (Math.abs(area) < 1e-12) {
      // degenerate (collinear) - fall back to average of points
      const n = points.length;
      const sx = points.reduce((s, p) => s + p.x, 0);
      const sy = points.reduce((s, p) => s + p.y, 0);
      return { x: sx / n, y: sy / n, area: 0 };
    }
    let cx = 0, cy = 0;
    for (let i = 0; i < points.length; i++) {
      const p1 = points[i], p2 = points[(i + 1) % points.length];
      const cross = p1.x * p2.y - p2.x * p1.y;
      cx += (p1.x + p2.x) * cross;
      cy += (p1.y + p2.y) * cross;
    }
    cx /= (6 * area);
    cy /= (6 * area);
    return { x: cx, y: cy, area };
  }

  // Verified: theta = 4*atan(bulge) is the CCW-signed included angle from p1 to p2.
  function bulgeToArc(p1, p2, bulge) {
    const dx = p2.x - p1.x, dy = p2.y - p1.y;
    const d = hypot(dx, dy);
    if (d < 1e-12 || Math.abs(bulge) < 1e-12) return null;
    const theta = 4 * Math.atan(bulge);
    const a = d / (2 * Math.tan(theta / 2));
    const nx = -dy / d, ny = dx / d;
    const cx = (p1.x + p2.x) / 2 + nx * a;
    const cy = (p1.y + p2.y) / 2 + ny * a;
    const r = hypot(p1.x - cx, p1.y - cy);
    let startAngle = Math.atan2(p1.y - cy, p1.x - cx);
    let endAngle = Math.atan2(p2.y - cy, p2.x - cx);
    if (endAngle <= startAngle) endAngle += Math.PI * 2;
    return { cx, cy, r, startAngle, endAngle };
  }

  function sampleArc(cx, cy, r, startAngle, endAngle, segments) {
    const pts = [];
    const n = Math.max(2, segments);
    for (let i = 0; i <= n; i++) {
      const t = startAngle + (endAngle - startAngle) * (i / n);
      pts.push({ x: cx + r * Math.cos(t), y: cy + r * Math.sin(t) });
    }
    return pts;
  }

  // Flattens a polyline (vertices with optional .bulge) into plain points for centroid/area purposes.
  function flattenPolyline(vertices, closed) {
    const out = [];
    const n = vertices.length;
    const segCount = closed ? n : n - 1;
    out.push({ x: vertices[0].x, y: vertices[0].y });
    for (let i = 0; i < segCount; i++) {
      const p1 = vertices[i];
      const p2 = vertices[(i + 1) % n];
      const bulge = p1.bulge || 0;
      if (Math.abs(bulge) > 1e-12) {
        const arc = bulgeToArc(p1, p2, bulge);
        if (arc) {
          const sweepDeg = Math.abs(arc.endAngle - arc.startAngle) * 180 / Math.PI;
          const segs = Math.max(3, Math.ceil(sweepDeg / 8));
          const pts = sampleArc(arc.cx, arc.cy, arc.r, arc.startAngle, arc.endAngle, segs);
          for (let k = 1; k < pts.length; k++) out.push(pts[k]);
          continue;
        }
      }
      out.push({ x: p2.x, y: p2.y });
    }
    return out;
  }

  // Transform a circle (cx,cy,r) by affine t. If the linear part is a similarity
  // transform, returns a circle; otherwise returns an ellipse.
  function transformCircle(t, cx, cy, r) {
    const svd = svd2x2(t.a, t.b, t.c, t.d);
    const center = transformPoint(t, cx, cy);
    const isSimilarity = svd.s1 < 1e-9 ? true : (Math.abs(svd.s1 - svd.s2) / svd.s1) < 0.002;
    if (isSimilarity) {
      return { type: 'circle', cx: center.x, cy: center.y, r: r * svd.s1 };
    }
    return {
      type: 'ellipse',
      cx: center.x, cy: center.y,
      majorX: r * svd.s1 * Math.cos(svd.theta),
      majorY: r * svd.s1 * Math.sin(svd.theta),
      ratio: svd.s1 > 1e-9 ? svd.s2 / svd.s1 : 1,
      startParam: 0, endParam: Math.PI * 2,
    };
  }

  // Transform an arc (cx,cy,r,startAngle,endAngle in radians, CCW sweep) by affine t.
  function transformArc(t, cx, cy, r, startAngle, endAngle) {
    const svd = svd2x2(t.a, t.b, t.c, t.d);
    const isSimilarity = svd.s1 < 1e-9 ? true : (Math.abs(svd.s1 - svd.s2) / svd.s1) < 0.002;
    if (isSimilarity) {
      const p1 = transformPoint(t, cx + r * Math.cos(startAngle), cy + r * Math.sin(startAngle));
      const p2 = transformPoint(t, cx + r * Math.cos(endAngle), cy + r * Math.sin(endAngle));
      const center = transformPoint(t, cx, cy);
      const newR = hypot(p1.x - center.x, p1.y - center.y);
      let a1 = Math.atan2(p1.y - center.y, p1.x - center.x);
      let a2 = Math.atan2(p2.y - center.y, p2.x - center.x);
      const det = t.a * t.d - t.b * t.c;
      if (det < 0) { const tmp = a1; a1 = a2; a2 = tmp; }
      if (a2 <= a1) a2 += Math.PI * 2;
      return { type: 'arc', cx: center.x, cy: center.y, r: newR, startAngle: a1, endAngle: a2 };
    }
    const center = transformPoint(t, cx, cy);
    let startParam = startAngle - svd.phi;
    let endParam = endAngle - svd.phi;
    while (startParam < 0) startParam += Math.PI * 2;
    while (startParam >= Math.PI * 2) startParam -= Math.PI * 2;
    endParam = endAngle - svd.phi;
    while (endParam <= startParam) endParam += Math.PI * 2;
    return {
      type: 'ellipse',
      cx: center.x, cy: center.y,
      majorX: r * svd.s1 * Math.cos(svd.theta),
      majorY: r * svd.s1 * Math.sin(svd.theta),
      ratio: svd.s1 > 1e-9 ? svd.s2 / svd.s1 : 1,
      startParam, endParam,
    };
  }

  function ellipsePoint(cx, cy, majorX, majorY, ratio, param) {
    const rot = Math.atan2(majorY, majorX);
    const major = hypot(majorX, majorY);
    const minor = major * ratio;
    const lx = major * Math.cos(param), ly = minor * Math.sin(param);
    return {
      x: cx + lx * Math.cos(rot) - ly * Math.sin(rot),
      y: cy + lx * Math.sin(rot) + ly * Math.cos(rot),
    };
  }

  // Transform an already-elliptical entity (DXF ELLIPSE, or a sheared SVG circle)
  // by a further affine t. Composes t's linear part with the ellipse's own shape matrix.
  function transformEllipse(t, e) {
    const La = e.majorX, Lc = e.majorY;
    const Lb = -e.ratio * e.majorY, Ld = e.ratio * e.majorX;
    const combA = t.a * La + t.b * Lc, combB = t.a * Lb + t.b * Ld;
    const combC = t.c * La + t.d * Lc, combD = t.c * Lb + t.d * Ld;
    const svd = svd2x2(combA, combB, combC, combD);
    const center = transformPoint(t, e.cx, e.cy);
    const isSimilarity = svd.s1 < 1e-9 ? true : (Math.abs(svd.s1 - svd.s2) / svd.s1) < 0.002;
    const isFull = (e.endParam - e.startParam) >= Math.PI * 2 - 1e-6;
    if (isSimilarity) {
      const p1 = transformPoint(t, ellipsePoint(e.cx, e.cy, e.majorX, e.majorY, e.ratio, e.startParam).x, ellipsePoint(e.cx, e.cy, e.majorX, e.majorY, e.ratio, e.startParam).y);
      const newR = hypot(p1.x - center.x, p1.y - center.y);
      if (isFull) return { type: 'circle', cx: center.x, cy: center.y, r: newR };
      const p2raw = ellipsePoint(e.cx, e.cy, e.majorX, e.majorY, e.ratio, e.endParam);
      const p2 = transformPoint(t, p2raw.x, p2raw.y);
      let a1 = Math.atan2(p1.y - center.y, p1.x - center.x);
      let a2 = Math.atan2(p2.y - center.y, p2.x - center.x);
      const det = t.a * t.d - t.b * t.c;
      if (det < 0) { const tmp = a1; a1 = a2; a2 = tmp; }
      if (a2 <= a1) a2 += Math.PI * 2;
      return { type: 'arc', cx: center.x, cy: center.y, r: newR, startAngle: a1, endAngle: a2 };
    }
    let startParam = e.startParam - svd.phi;
    while (startParam < 0) startParam += Math.PI * 2;
    while (startParam >= Math.PI * 2) startParam -= Math.PI * 2;
    let endParam = e.endParam - svd.phi;
    while (endParam <= startParam) endParam += Math.PI * 2;
    return {
      type: 'ellipse',
      cx: center.x, cy: center.y,
      majorX: svd.s1 * Math.cos(svd.theta),
      majorY: svd.s1 * Math.sin(svd.theta),
      ratio: svd.s1 > 1e-9 ? svd.s2 / svd.s1 : 1,
      startParam, endParam,
    };
  }

  // Transforms one polyline vertex list, flattening bulge (arc) segments into
  // extra straight vertices whenever the transform introduces shear/non-uniform
  // scale (a circular bulge arc cannot become an elliptical arc within LWPOLYLINE).
  function transformPolylinePoints(t, points, closed) {
    const svd = svd2x2(t.a, t.b, t.c, t.d);
    const isSimilarity = svd.s1 < 1e-9 ? true : (Math.abs(svd.s1 - svd.s2) / svd.s1) < 0.002;
    const det = t.a * t.d - t.b * t.c;
    const n = points.length;
    const segCount = closed ? n : n - 1;
    const out = [];
    const tp = (p) => transformPoint(t, p.x, p.y);
    out.push(tp(points[0]));
    for (let i = 0; i < segCount; i++) {
      const p1 = points[i], p2 = points[(i + 1) % n];
      const bulge = p1.bulge || 0;
      const targetVertex = out[out.length - 1];
      if (Math.abs(bulge) > 1e-12) {
        if (isSimilarity) {
          const newBulge = det < 0 ? -bulge : bulge;
          targetVertex.bulge = newBulge;
          out.push(tp(p2));
          continue;
        }
        const arc = bulgeToArc(p1, p2, bulge);
        if (arc) {
          const ell = transformArc(t, arc.cx, arc.cy, arc.r, arc.startAngle, arc.endAngle);
          if (ell.type === 'ellipse') {
            const sweepDeg = Math.abs(ell.endParam - ell.startParam) * 180 / Math.PI;
            const segs = Math.max(3, Math.ceil(sweepDeg / 6));
            for (let k = 1; k <= segs; k++) {
              const param = ell.startParam + (ell.endParam - ell.startParam) * (k / segs);
              const pt = ellipsePoint(ell.cx, ell.cy, ell.majorX, ell.majorY, ell.ratio, param);
              out.push({ x: pt.x, y: pt.y, bulge: 0 });
            }
            continue;
          }
          // similarity result after all (shouldn't normally happen here) - keep as arc bulge
          targetVertex.bulge = bulge;
          out.push(tp(p2));
          continue;
        }
      }
      out.push(tp(p2));
    }
    if (closed) out.pop(); // last point duplicates the (already transformed) first vertex
    return out.map(p => ({ x: p.x, y: p.y, bulge: p.bulge || 0 }));
  }

  // Transforms any internal entity by affine t, returning a new entity object
  // (id/layer preserved). Used for materializing a corrected DXF for export.
  function transformEntity(t, e) {
    if (e.type === 'line') {
      const p1 = transformPoint(t, e.x1, e.y1), p2 = transformPoint(t, e.x2, e.y2);
      return { ...e, x1: p1.x, y1: p1.y, x2: p2.x, y2: p2.y };
    }
    if (e.type === 'point') {
      const p = transformPoint(t, e.x, e.y);
      return { ...e, x: p.x, y: p.y };
    }
    if (e.type === 'circle') {
      const res = transformCircle(t, e.cx, e.cy, e.r);
      return { id: e.id, layer: e.layer, ...res };
    }
    if (e.type === 'arc') {
      const res = transformArc(t, e.cx, e.cy, e.r, e.startAngle, e.endAngle);
      return { id: e.id, layer: e.layer, ...res };
    }
    if (e.type === 'ellipse') {
      const res = transformEllipse(t, e);
      return { id: e.id, layer: e.layer, ...res };
    }
    if (e.type === 'polyline') {
      const points = transformPolylinePoints(t, e.points, e.closed);
      return { ...e, points };
    }
    return e;
  }

  return {
    solveLinearSystem, fitAffine, identityTransform, transformPoint,
    svd2x2, decompose, reflectionAxis, removeReflection, polygonArea, polygonCentroid, convexHull,
    pointInPolygon, pointSegmentDist, distToPolygon,
    bulgeToArc, sampleArc, flattenPolyline, transformCircle, transformArc,
    ellipsePoint, transformEllipse, transformEntity, transformPolylinePoints,
    hypot,
  };
})();
