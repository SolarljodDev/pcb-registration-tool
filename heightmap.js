// Height-map probing: contour/hole detection, scan-grid generation in the
// board's own (nominal) coordinates, live scanning over TC.serial with a
// "relative hop" probe cycle, scattered-data interpolation (Delaunay
// triangulation + barycentric linear, see makeInterpolator), and an
// optional ioSender-compatible .map export for reference/viewing.
//
// Deliberately NOT producing a rotated grid file: the .map format (see
// buildMapXml) is a plain axis-aligned rectangle in machine coordinates and
// has no concept of rotation, and ioSender's own bilinear apply crashes on
// unprobed grid cells. So the map that actually matters here is the
// in-browser one: a scattered point cloud of real measurements, triangulated
// and linearly interpolated directly against whatever XY the exported G-code
// visits (gcode-writer.js). The grid itself lives in the board's nominal space and
// only gets mapped through the affine transform per point, which is what
// makes the scan follow the board's real (possibly rotated/sheared) footprint
// on the table instead of an axis-aligned machine rectangle.
//
// "Real"/"machine" coordinates throughout this file mean *work* coordinates
// (the same frame as the reference points and the exported G-code) - runScan
// self-calibrates each [PRB:] result into that frame against a live status
// read rather than assuming which frame [PRB:] itself uses (see runScan's
// own comment), so it lines up with everything else that queries the
// interpolator.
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

  // Sample points along any entity's geometry (open or closed) for hull-
  // wrapping purposes - lines contribute their endpoints, circles/arcs/
  // ellipses are sampled around their curve, polylines are flattened.
  function entityPoints(e) {
    const ARC_SEGS = 24;
    switch (e.type) {
      case 'line': return [{ x: e.x1, y: e.y1 }, { x: e.x2, y: e.y2 }];
      case 'point': return [{ x: e.x, y: e.y }];
      case 'circle': return TC.geo.sampleArc(e.cx, e.cy, e.r, 0, Math.PI * 2, ARC_SEGS);
      case 'arc': return TC.geo.sampleArc(e.cx, e.cy, e.r, e.startAngle, e.endAngle, Math.max(3, ARC_SEGS));
      case 'ellipse': {
        const pts = [];
        const start = e.startParam || 0, end = e.endParam == null ? Math.PI * 2 : e.endParam;
        for (let i = 0; i <= ARC_SEGS; i++) {
          pts.push(TC.geo.ellipsePoint(e.cx, e.cy, e.majorX, e.majorY, e.ratio, start + (end - start) * (i / ARC_SEGS)));
        }
        return pts;
      }
      case 'polyline': return TC.geo.flattenPolyline(e.points, e.closed);
      default: return [];
    }
  }

  // Synthesizes a board outline by shrink-wrapping (convex hull) every
  // entity on the layer, for sources with no closed shape to auto-detect -
  // G-code toolpaths (only lines/arcs, never closed polylines) and DXF/SVG
  // files whose board edge isn't drawn as a single closed loop.
  //
  // Only real cutting geometry (G1/G2/G3 - line/arc/circle/polyline/ellipse)
  // contributes: rapids (G0) are just the tool flying above the work between
  // cuts (e.g. from the origin out to the first cut), and 'point' entities
  // are drill/reference markers, not perimeter - either would stretch the
  // outline into corners where nothing is actually machined. The real
  // cut-start point isn't lost by dropping rapids - it's still the start
  // vertex of the cutting line/arc that follows the rapid.
  function computeWrapOutline(entities) {
    let pts = [];
    for (const e of entities) {
      if (e.rapid || e.type === 'point') continue;
      pts = pts.concat(entityPoints(e));
    }
    const hull = TC.geo.convexHull(pts);
    if (hull.length < 3) return null;
    return { kind: 'polygon', entityId: null, synthetic: true, points: hull, area: Math.abs(TC.geo.polygonArea(hull)) };
  }

  function autoDetectOutline(entities) {
    const shapes = getClosedShapes(entities);
    if (shapes.length) return shapes.reduce((best, s) => (!best || s.area > best.area) ? s : best, null);
    return computeWrapOutline(entities);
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

  // ---------------- proximity-to-cut exclusion ----------------
  // Turns every non-rapid entity into flat line segments for distance
  // testing. This is what actually excludes an arbitrary concave void (the
  // inside of a letter "C", open board area between traces) - the
  // outline/holes checks above only understand genuinely closed shapes
  // (circle or closed polyline), which a G-code toolpath tracing a concave
  // cutout never produces. Distance-to-real-geometry needs no closed shape
  // at all, so it carves out any void regardless of its outline.
  function buildCutSegments(entities) {
    const segs = [];
    const addPts = (pts, closed) => {
      for (let i = 0; i < pts.length - 1; i++) segs.push({ x1: pts[i].x, y1: pts[i].y, x2: pts[i + 1].x, y2: pts[i + 1].y });
      if (closed && pts.length > 2) segs.push({ x1: pts[pts.length - 1].x, y1: pts[pts.length - 1].y, x2: pts[0].x, y2: pts[0].y });
    };
    const ARC_SEGS = 24;
    for (const e of entities) {
      if (e.rapid) continue; // travel, not material - see computeWrapOutline
      switch (e.type) {
        case 'line': segs.push({ x1: e.x1, y1: e.y1, x2: e.x2, y2: e.y2 }); break;
        case 'point': segs.push({ x1: e.x, y1: e.y, x2: e.x, y2: e.y }); break;
        case 'circle': addPts(TC.geo.sampleArc(e.cx, e.cy, e.r, 0, Math.PI * 2, ARC_SEGS), true); break;
        case 'arc': addPts(TC.geo.sampleArc(e.cx, e.cy, e.r, e.startAngle, e.endAngle, Math.max(3, ARC_SEGS)), false); break;
        case 'ellipse': {
          const pts = [];
          const start = e.startParam || 0, end = e.endParam == null ? Math.PI * 2 : e.endParam;
          for (let i = 0; i <= ARC_SEGS; i++) pts.push(TC.geo.ellipsePoint(e.cx, e.cy, e.majorX, e.majorY, e.ratio, start + (end - start) * (i / ARC_SEGS)));
          addPts(pts, false);
          break;
        }
        case 'polyline': addPts(TC.geo.flattenPolyline(e.points, e.closed), e.closed); break;
      }
    }
    return segs;
  }

  function distToCutSegments(x, y, segs) {
    let best = Infinity;
    for (const s of segs) {
      const d = TC.geo.pointSegmentDist(x, y, s.x1, s.y1, s.x2, s.y2);
      if (d < best) best = d;
    }
    return best;
  }

  // ---------------- path-based probe point sampling ----------------
  // Boundary-discretization, COMSOL-mesher style, applied directly to the
  // toolpath instead of an approximated board outline: walk every real cut
  // (G1/G2/G3 - never rapids, never drill/reference 'point' entities) in
  // file order, drop a candidate every `step` of arc length. The running
  // tally continues across entity boundaries as long as they're physically
  // continuous (this entity's start meets the previous one's end) - true for
  // the many tiny consecutive G1 records a curve-flattened CAM export splits
  // one continuous cut into, so they don't each contribute their own
  // redundant point - but resets, and always emits a candidate at the new
  // entity's own start, wherever there's a real gap (the only way to reach a
  // disconnected start without a continuous cut is a rapid, which is already
  // excluded, so a gap here always means a genuinely separate physical
  // feature: a different ring, an isolated tick mark). Without this, a
  // feature shorter than `step` could go completely unsampled if the running
  // tally simply never happened to land inside its short span.
  //
  // These run-start candidates aren't privileged over any other candidate -
  // see sampleAlongPath, which puts all of them through the same distance
  // filter as everything else.
  function resamplePathByArcLength(entities, step) {
    const candidates = [];
    let distSoFar = 0, nextMark = 0;
    let lastPt = null;
    const CONTINUITY_EPS = 1e-6;
    for (const e of entities) {
      if (e.rapid || e.type === 'point') continue;
      const pts = entityPoints(e);
      if (!pts.length) continue;

      const start = pts[0];
      const continuous = lastPt && Math.hypot(start.x - lastPt.x, start.y - lastPt.y) < CONTINUITY_EPS;
      if (!continuous) {
        candidates.push({ x: start.x, y: start.y });
        nextMark = distSoFar + step;
      }

      for (let i = 0; i < pts.length - 1; i++) {
        const a = pts[i], b = pts[i + 1];
        const segLen = Math.hypot(b.x - a.x, b.y - a.y);
        if (segLen < 1e-12) continue;
        while (nextMark <= distSoFar + segLen) {
          const t = (nextMark - distSoFar) / segLen;
          candidates.push({ x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t });
          nextMark += step;
        }
        distSoFar += segLen;
      }
      lastPt = pts[pts.length - 1];
    }
    return candidates;
  }

  // Vertices to seed the scan with so the board's own boundary is always
  // covered - the real closed shape if auto-detection found one, otherwise
  // the convex-hull wrap (see autoDetectOutline/computeWrapOutline). A
  // circle outline gets sampled at roughly `step` spacing around its
  // circumference so it's consistent with everything else; a polygon
  // outline's vertices (hull corners, or a real closed shape's own corners)
  // are used directly.
  function outlineNodes(outline, step) {
    if (!outline) return [];
    if (outline.kind === 'circle') {
      const n = Math.max(8, Math.ceil((2 * Math.PI * outline.r) / step));
      return TC.geo.sampleArc(outline.cx, outline.cy, outline.r, 0, Math.PI * 2, n);
    }
    return outline.points;
  }

  function sampleAlongPath(entities, step, opts) {
    opts = opts || {};
    const tolerancePct = opts.tolerancePct == null ? 15 : opts.tolerancePct;
    const holes = opts.holes || [];
    const margin = opts.margin || 0;
    const tol = step * (1 + tolerancePct / 100);
    const inHole = p => holes.some(h => excludedByHole(p.x, p.y, h, margin));

    // Outline nodes (the board's own outer boundary - see outlineNodes) go
    // first in candidate order, so the boundary gets priority when two
    // candidates are mutually too close and everything else gets a head
    // start to thin against - but they go through the exact same greedy
    // min-distance filter as every other candidate, no exceptions: a densely
    // sampled contour (a near-circular hull, or a fine circle-outline
    // sampling) gets thinned down just like any other crowded stretch of the
    // real toolpath.
    const outline = autoDetectOutline(entities);
    const outlineCandidates = outlineNodes(outline, step).filter(p => !inHole(p));
    let pathCandidates = resamplePathByArcLength(entities, step);
    if (holes.length) pathCandidates = pathCandidates.filter(p => !inHole(p));
    const candidates = outlineCandidates.concat(pathCandidates);
    if (!candidates.length) return [];

    const placed = [];
    for (const c of candidates) {
      let minD = Infinity;
      // Scan most-recently-placed first: spatial/temporal locality along a
      // continuous path means the blocking neighbour is almost always one
      // of the last few points placed, so this hits the early-exit fast
      // instead of rescanning from the far end of a long-running scan.
      for (let k = placed.length - 1; k >= 0; k--) {
        const d = Math.hypot(c.x - placed[k].x, c.y - placed[k].y);
        if (d < minD) minD = d;
        if (minD < tol) break;
      }
      if (minD >= tol) placed.push(c);
    }
    return placed;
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
    const cutSegments = opts.cutSegments;
    const maxCutDist = opts.maxCutDist;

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
        // No nearby cut geometry (line/arc/circle actually milled) - this is
        // what excludes an arbitrary concave void (e.g. inside a letter "C")
        // that the outline/holes checks above can't represent at all.
        if (included && cutSegments && cutSegments.length && maxCutDist != null) {
          if (distToCutSegments(x, y, cutSegments) > maxCutDist) included = false;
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
  // Good on a solid rectangular grid (near-optimal, zero backtracking risk),
  // but on a grid with exclusions it jumps blindly wherever a column happens
  // to have a gap, even when a closer unvisited point exists elsewhere - see
  // nearestNeighborOrder below, which is what's actually wired up in the UI.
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

  // Greedy nearest-unvisited-point traversal (same idea Aspire/VCarve use to
  // order disconnected toolpath regions): at every step, visit whichever
  // included point hasn't been probed yet is physically closest to wherever
  // the probe currently is. This keeps every hop small by construction,
  // matching the "relative hop" probe cycle's core assumption (see runScan -
  // the search range only covers +-hopHeight around the *previous* touch, so
  // it only stays safe/fast if consecutive points are actually close). It
  // also naturally hugs the boundary of an excluded region (a hole, or a
  // concave cutout like the inside of a letter "C") instead of slicing
  // straight across it the way a fixed column sweep does whenever a gap
  // happens to fall mid-column.
  //
  // O(n^2) (rescans all remaining points every step) - fine at the scan point
  // counts this tool deals with (tens to a few hundred). Works on any flat
  // list of {x,y,...} points, grid-based or path-sampled alike - starts at
  // whichever point is first in the input list, so callers control point 0
  // (e.g. the grid wrapper below keeps serpentineOrder's old starting corner;
  // sampleAlongPath already starts at the first plunge).
  function nearestNeighborOrderFromPoints(points) {
    const remaining = points.slice();
    if (!remaining.length) return [];

    const order = [remaining.shift()];
    let cur = order[0];
    while (remaining.length) {
      let bestIdx = 0, bestD = Infinity;
      for (let k = 0; k < remaining.length; k++) {
        const dx = remaining[k].x - cur.x, dy = remaining[k].y - cur.y;
        const d = dx * dx + dy * dy;
        if (d < bestD) { bestD = d; bestIdx = k; }
      }
      cur = remaining.splice(bestIdx, 1)[0];
      order.push(cur);
    }
    return order;
  }

  // Grid-plan wrapper: collects included points in the same order
  // serpentineOrder would encounter them (so point 0 stays the same corner),
  // then hands off to the flat-list version above.
  function nearestNeighborOrder(plan) {
    const points = [];
    for (const col of plan.grid) for (const pt of col) if (pt.included) points.push(pt);
    return nearestNeighborOrderFromPoints(points);
  }

  // ---------------- scattered-data interpolation ----------------
  // samples: [{x,y,z}] in real (work) coordinates. Two schemes:
  //
  //   makeTriInterpolator (default) - Delaunay triangulation + barycentric
  //     linear interpolation. Physically correct for a probed surface: Z at
  //     any query is the plane through the 3 measured points of the triangle
  //     that actually surrounds it. Only those 3 real neighbours contribute
  //     (exactly, with weights summing to 1); a measurement metres away has
  //     zero influence, unlike IDW's 1/d^2 which invents a fictitious long-
  //     range coupling. Exact at every sample, continuous across triangle
  //     edges, and it handles the gappy/non-grid scans (holes, cutouts,
  //     wrapped outlines) that a grid-bilinear scheme can't.
  //
  //   makeIdwInterpolator - the old inverse-distance fallback, used only when
  //     the samples can't be triangulated (fewer than 3 points, or all
  //     collinear so Delaunay yields no triangles).
  //
  // makeInterpolator picks between them. Both share the same signature:
  // (x, y) -> zDelta, and never throw / return undefined.

  function makeIdwInterpolator(samples, opts) {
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

  // Barycentric weights of (px,py) w.r.t triangle A,B,C. Returns {a,b,c}
  // (weights summing to 1, one per vertex) or null for a degenerate triangle.
  function barycentric(px, py, A, B, C) {
    const v0x = B.x - A.x, v0y = B.y - A.y;
    const v1x = C.x - A.x, v1y = C.y - A.y;
    const v2x = px - A.x, v2y = py - A.y;
    const den = v0x * v1y - v1x * v0y;
    if (Math.abs(den) < 1e-12) return null;
    const b = (v2x * v1y - v1x * v2y) / den;
    const c = (v0x * v2y - v2x * v0y) / den;
    return { a: 1 - b - c, b, c };
  }

  // Delaunay mesh edges for visualization only (the interpolator above
  // builds and walks its own triangulation internally - this is a separate,
  // deduplicated edge list purely so the UI can draw the mesh).
  function triangulateEdges(points) {
    const del = (typeof window !== 'undefined' && window.Delaunator) || (typeof Delaunator !== 'undefined' ? Delaunator : null);
    if (!del || points.length < 3) return [];
    const d = del.from(points, p => p.x, p => p.y);
    const tris = d.triangles;
    const seen = new Set();
    const edges = [];
    for (let t = 0; t < tris.length; t += 3) {
      const idx = [tris[t], tris[t + 1], tris[t + 2]];
      for (let k = 0; k < 3; k++) {
        const a = idx[k], b = idx[(k + 1) % 3];
        const key = a < b ? a + '_' + b : b + '_' + a;
        if (seen.has(key)) continue;
        seen.add(key);
        edges.push({ x1: points[a].x, y1: points[a].y, x2: points[b].x, y2: points[b].y });
      }
    }
    return edges;
  }

  function nearestSample(samples, x, y) {
    let best = samples[0], bestD = Infinity;
    for (const s of samples) {
      const d = (s.x - x) * (s.x - x) + (s.y - y) * (s.y - y);
      if (d < bestD) { bestD = d; best = s; }
    }
    return best;
  }

  function makeTriInterpolator(samples) {
    const del = (typeof window !== 'undefined' && window.Delaunator) || (typeof Delaunator !== 'undefined' ? Delaunator : null);
    if (!del || samples.length < 3) return null;
    const d = del.from(samples, s => s.x, s => s.y);
    const tris = d.triangles;
    if (!tris.length) return null; // collinear -> no triangulation

    // Small negative tolerance so a query exactly on a shared edge/vertex
    // still lands in one triangle instead of falling through every test.
    const EPS = -1e-9;
    let lastT = 0; // spatial-coherence cache: consecutive G-code queries are
                   // close, so the previous triangle is usually still the hit.

    function tryTri(t, x, y) {
      const A = samples[tris[t]], B = samples[tris[t + 1]], C = samples[tris[t + 2]];
      const w = barycentric(x, y, A, B, C);
      if (!w || w.a < EPS || w.b < EPS || w.c < EPS) return null;
      return w.a * A.z + w.b * B.z + w.c * C.z;
    }

    return function interpolateZ(x, y) {
      let z = tryTri(lastT, x, y);
      if (z != null) return z;
      for (let t = 0; t < tris.length; t += 3) {
        z = tryTri(t, x, y);
        if (z != null) { lastT = t; return z; }
      }
      // Outside the convex hull of the measured points (e.g. a query right at
      // the board edge, just past the outermost probe) - no triangle contains
      // it, so clamp to the nearest actual measurement rather than extrapolate.
      return nearestSample(samples, x, y).z;
    };
  }

  function makeInterpolator(samples, opts) {
    return makeTriInterpolator(samples) || makeIdwInterpolator(samples, opts);
  }

  // Used only by runScan's miss handling (see below): unlike
  // makeTriInterpolator's own nearestSample fallback (right for the finished
  // map, which must have no holes), this returns null whenever the query
  // point isn't actually enclosed by three already-known points - i.e. isn't
  // genuinely "surrounded" - instead of guessing via extrapolation from
  // whatever real point happens to be closest. A miss out past the edge of
  // what's been scanned so far (nothing on one side yet) has no real
  // neighbours to average, so the caller falls back to the last real touch
  // there instead of averaging.
  function triangleSurroundedZ(knownPoints, x, y) {
    const del = (typeof window !== 'undefined' && window.Delaunator) || (typeof Delaunator !== 'undefined' ? Delaunator : null);
    if (!del || knownPoints.length < 3) return null;
    const d = del.from(knownPoints, s => s.x, s => s.y);
    const tris = d.triangles;
    const EPS = -1e-9;
    for (let t = 0; t < tris.length; t += 3) {
      const A = knownPoints[tris[t]], B = knownPoints[tris[t + 1]], C = knownPoints[tris[t + 2]];
      const w = barycentric(x, y, A, B, C);
      if (w && w.a >= EPS && w.b >= EPS && w.c >= EPS) return w.a * A.z + w.b * B.z + w.c * C.z;
    }
    return null; // outside the hull of what's been measured so far - not surrounded
  }

  // A move is a "big jump" when the two points are farther apart (in real/
  // machine space) than the scan's own point spacing would predict - which
  // only happens when whatever lies between them was excluded from the scan
  // (a hole, a cutout interior like the inside of a letter "C") or skipped
  // by the path sampler's minimum-distance thinning. Distance-based rather
  // than grid-index-based so it works for both the grid-based plan and the
  // path-sampled point list (which has no i/j at all).
  function isBigJump(prevReal, curReal, thresholdDist) {
    if (thresholdDist == null) return false;
    return Math.hypot(curReal.x - prevReal.x, curReal.y - prevReal.y) > thresholdDist;
  }

  // Dedicated slow feed (mm/min) for point 0's fine/final touch specifically
  // - see runScan's header comment for why this one touch gets extra care.
  const ZERO_FINE_FEED = 25;

  // How far (mm) the machine's actual XY may sit from point 0's target before
  // the scan refuses to start. Point 0 is probed wherever the machine
  // physically is, and its reading is the reference every other sample's
  // frame correction is derived from, so "the machine is at point 0" is a
  // hard precondition - not a nicety. Violating it does not degrade the scan
  // gracefully: it shifts the *entire* height map by the discrepancy, which
  // then compensates every cut at the wrong place while still looking like a
  // perfectly plausible map. Tight on purpose - a manual jog that is a
  // millimetre off is already worth stopping for on PCB-scale features.
  const POINT0_XY_TOLERANCE = 1.0;

  // ---------------- live scanning over TC.serial ----------------
  // orderedPoints: nominal-space points from serpentineOrder(). transform:
  // TC.geo affine (nominal -> real machine), or null for identity (layer 1).
  // Point 0 is normally probed exactly where the machine already is - the
  // caller must have jogged there manually first (shown to the user
  // beforehand) - a deliberate safety gate for a fresh scan, since nothing
  // has verified the transform/Z clearance against the real board yet.
  // params.autoMoveToFirst skips that gate (used for re-measuring already-
  // scanned points, where the board/transform are already known-good): it
  // lifts a safe travelHeight above wherever the machine currently is, an
  // automatic G0 to point 0's XY, then a generous blind probe - same
  // "big jump" treatment every other point gets when it can't assume the
  // surface is close to a known previous touch. Every point after 0 moves in
  // XY only, at whatever Z the previous retract left the machine at -
  // normally `hopHeight` above the last touch, but `travelHeight` (a taller,
  // safer clearance) above it for a big jump, since the surface on the far
  // side of an excluded gap can't be assumed to be within hopHeight of the
  // last touch the way an adjacent grid point can.
  async function runScan(serial, orderedPoints, transform, params, callbacks) {
    callbacks = callbacks || {};
    if (!orderedPoints.length) throw new Error('Нет ни одной точки для сканирования (все исключены?)');
    const raw = [];
    const total = orderedPoints.length;
    const travelHeight = Math.max(params.travelHeight || 0, params.hopHeight);

    // [PRB:...] is reported in some coordinate frame that may or may not
    // match work coordinates (the frame reference points/the affine
    // transform/exported G-code all use) - rather than assume which,
    // self-calibrate against it empirically: point 0's XY doesn't move
    // during its own probe (a Z-only G38.2), so whatever it reports there
    // MUST equal the machine's actual work position from just before -
    // wpos0 captures that, and the offset gets subtracted from every sample
    // once the scan is done. This is robust regardless of firmware/config
    // quirks around [PRB:]'s frame (a previous version of this code assumed
    // it's always raw machine coordinates and applied a fixed WCO
    // correction - if that assumption didn't hold for a given setup, every
    // sample would end up shifted, silently turning the whole compensation
    // into a bogus near-constant offset once exported, e.g. cutting in air).
    //
    // Must be read right before point 0's probe, not here at the top: with
    // autoMoveToFirst on, the machine still moves in XY (the automatic G0 to
    // point 0's target further down) between here and the probe - reading it
    // this early would capture wherever the machine happened to be sitting
    // *before* that move instead, breaking the "didn't move" invariant this
    // whole calibration depends on and baking a constant XY error (the size
    // of that unrelated move) into every sample.
    let wpos0 = null;

    let prevM = null;
    let z0 = null; // the Z value subtracted from every touch's raw probe.z -
                    // established right after point 0, as soon as it's known,
                    // so every raw entry (including the one handed to
                    // onProgress for live-progress coloring) already carries
                    // its final `z`, same shape as the returned samples below.
                    // Three different quantities depending on zeroZAtFirst /
                    // keepZOrigin - see the point-0 assignment further down
                    // for why each is correct for its own case.
    let offsetX = null, offsetY = null; // the XY calibration offset (see
                    // below) - computed right after point 0 rather than only
                    // at the very end, so a later missed point's synthetic
                    // entry (see params.ignoreMisses) can be expressed in the
                    // same raw frame as everything else.
    let lastGood = null; // most recently *actually touched* raw entry - used
                    // as the spatial fallback for a missed point's Z when it
                    // has no real neighbours to average (see the miss
                    // handling below); never fed into a motion command (see
                    // why in that same block).
    let forceSafeApproach = false; // set after a miss: the next point can't
                    // assume a nearby known-good Z to hop from either.
    for (let idx = 0; idx < orderedPoints.length; idx++) {
      const pt = orderedPoints[idx];
      callbacks.onStart && callbacks.onStart(idx, total, pt);
      const m = transform ? TC.geo.transformPoint(transform, pt.x, pt.y) : { x: pt.x, y: pt.y };

      let probeRes = null;
      let missErr = null;
      try {
        if (idx === 0) {
          // Point 0 becomes z0 - the reference every other point's delta gets
          // measured against, be it "relative to this touch" (zeroZAtFirst,
          // or the plain default), or "the machine-to-work Z offset measured
          // at this touch" (keepZOrigin - see the idx===0 branch below) -
          // either way it must be probed with at least as much accuracy as
          // every other point, never less. It used to always get a single
          // (coarse) touch regardless of the doubleTouch setting, while every
          // other point below could get the accurate coarse+fine treatment:
          // any probe overshoot specific to that single coarse touch became a
          // *systematic* offset baked into literally every other point's
          // delta (since they're all `rawZ - z0`), reading as the whole board
          // being uniformly higher/lower than it really is - e.g. a real-
          // world case of this looked exactly like "cuts everywhere slightly
          // too high" despite the height-map itself being otherwise correct.
          //
          // So point 0 always gets the coarse+fine treatment - regardless of
          // the doubleTouch checkbox - and the fine pass runs at its own slow,
          // dedicated feed (ZERO_FINE_FEED) rather than reusing params.probeFeed,
          // for extra precision on specifically this one make-or-break touch
          // (less feed means less controller-latency-driven overshoot).
          if (params.autoMoveToFirst) {
            await serial.send(`G91 G1 Z${fmt(travelHeight)} F${fmt(params.probeFeed)}`);
            await serial.send('G90');
            await serial.send(`G90 G0 X${fmt(m.x)} Y${fmt(m.y)}`);
          }
          // Read now, not before the block above: this is the last moment
          // XY is guaranteed unchanged before the probe touches down (see
          // the comment on wpos0's declaration).
          //
          // Wait for motion to actually stop first. grblHAL answers "ok" for
          // G0/G1 as soon as the line is accepted into the planner buffer,
          // NOT when the move finishes - only G38.2 is synchronous (that's
          // the assumption serial.js's header documents, and it holds for
          // probes specifically). So the auto-move above is very likely still
          // running here; reading the position without waiting captures a
          // mid-travel XY, which then becomes a constant offset on every
          // sample in the scan.
          await serial.waitIdle();
          wpos0 = await serial.getCurrentWPos();

          // Hard gate on the calibration's precondition (see
          // POINT0_XY_TOLERANCE): the machine must actually be standing at
          // point 0 right now - auto-moved just above, or jogged there by
          // hand. Every failure mode that has silently shifted a whole map
          // shows up right here as a mismatch: a position read that is stale
          // or taken mid-travel, an operator who never jogged to the first
          // point, or a stale cached page still running an older build of
          // this file. Cheap to check, and it turns an invisible constant
          // offset baked into every sample into an error that names both
          // positions.
          const wposErr = Math.hypot(wpos0.x - m.x, wpos0.y - m.y);
          if (!(wposErr <= POINT0_XY_TOLERANCE)) {
            const e = new Error(
              `Станок не в первой точке скана: он в X${fmt(wpos0.x)} Y${fmt(wpos0.y)}, ` +
              `а точка 1 - в X${fmt(m.x)} Y${fmt(m.y)} (расхождение ${wposErr.toFixed(2)} мм). ` +
              `Скан остановлен: иначе вся карта высот уехала бы на эту величину относительно траектории. ` +
              `Подведите щуп джогом точно над первой точкой (или включите автоподъезд к первой точке). ` +
              `Если автоподъезд уже включён - обновите страницу с очисткой кэша (Ctrl+Shift+R).`);
            e.fatalSetup = true; // see the catch below - not a probe miss
            throw e;
          }
          // With autoMoveToFirst the XY here is known by construction - we
          // just commanded G0 to exactly m and waited for the motion to
          // finish - so calibrate against m itself rather than against a
          // status report. That demotes the report from an *input* of the
          // calibration to a pure cross-check (the guard above): firmware
          // whose WPos lags, rounds, or reports in an unexpected frame can
          // then only stop the scan, never skew the map. Manual mode has no
          // second source - where the operator parked the probe is genuinely
          // known only to the machine - so there wpos0 stays the reference.
          if (params.autoMoveToFirst) wpos0 = { x: m.x, y: m.y, z: wpos0.z };
          const coarseRange = params.autoMoveToFirst ? travelHeight + params.firstDescent : params.firstDescent;
          await serial.send(`G91 G38.2 Z-${fmt(coarseRange)} F${fmt(params.probeFeed)}`);
          await serial.send(`G0 Z${fmt(params.hopHeight)}`);
          await serial.send('G90');
          probeRes = await serial.send(`G91 G38.2 Z-${fmt(2 * params.hopHeight)} F${fmt(ZERO_FINE_FEED)}`);
          await serial.send('G90');
        } else {
          const bigJumpByDistance = isBigJump(prevM, m, params.bigJumpDist);
          const bigJump = forceSafeApproach || bigJumpByDistance;
          // extraLift assumes the machine is currently sitting at hopHeight
          // above a known touch (the normal post-retract state) and lifts
          // the *rest* of the way to travelHeight. After a miss, the
          // recovery climb (see below) already put it at travelHeight above
          // lastGood - adding extraLift on top of that would double the
          // clearance for no reason. forceSafeApproach suppresses it for
          // exactly that case.
          const extraLift = (bigJumpByDistance && !forceSafeApproach) ? travelHeight - params.hopHeight : 0;

          if (extraLift > 0) await serial.send(`G91 G1 Z${fmt(extraLift)} F${fmt(params.probeFeed)}`);
          await serial.send(`G90 G0 X${fmt(m.x)} Y${fmt(m.y)}`);
          // travelHeight only sizes *this* flight envelope - how high to be
          // while travelling in XY so a big jump clears tall obstacles
          // anywhere on the board. It used to also size the probing search
          // range below (travelHeight + hopHeight for any bigJump point),
          // which meant a real hole/void encountered there had the probe
          // commit to one continuous G38.2 covering that whole distance
          // before reporting a miss - a long, uninterrupted plunge for a
          // generous travelHeight (set to clear tall components), and worse:
          // if that distance reached past the board into the spoilboard/bed
          // under a genuine hole, the probe could contact *that* and log it
          // as a bogus touch instead of a miss. So back off to the normal
          // hopHeight cruise altitude with a plain (non-probing) move first
          // - retracing exactly the clearance climb above - and let the
          // actual probing search stay the same small +-hopHeight band an
          // ordinary point uses, regardless of how tall travelHeight is set.
          if (bigJump) await serial.send(`G91 G1 Z-${fmt(travelHeight - params.hopHeight)} F${fmt(params.probeFeed)}`);
          await serial.send('G90');
          const firstSearchRange = 2 * params.hopHeight;
          if (params.doubleTouch) {
            probeRes = await serial.send(`G91 G38.2 Z-${fmt(firstSearchRange)} F${fmt(params.probeFeed)}`);
            if (probeRes.probe && probeRes.probe.success) {
              await serial.send(`G0 Z${fmt(params.hopHeight)}`);
              await serial.send('G90');
              probeRes = await serial.send(`G91 G38.2 Z-${fmt(2 * params.hopHeight)} F${fmt(params.probeFeed)}`);
            }
          } else {
            probeRes = await serial.send(`G91 G38.2 Z-${fmt(firstSearchRange)} F${fmt(params.probeFeed)}`);
          }
          await serial.send('G90');
        }

        if (!probeRes.probe || !probeRes.probe.success) {
          throw new Error('нет контакта');
        }
      } catch (err) {
        // A broken setup precondition (see POINT0_XY_TOLERANCE) is not a
        // probe miss - rethrow as-is so its own actionable message reaches
        // the user instead of being wrapped in the "щуп не сработал" text
        // below, and so ignoreMisses can never swallow it.
        if (err.fatalSetup) throw err;
        missErr = err;
      }

      if (missErr) {
        // A G38.2 that never triggers alarms the controller (grblHAL, like
        // Grbl, treats an untriggered "must-contact" probe as a fault) - by
        // default that aborts the whole scan (idx 0 always does, since
        // there's no z0/prior touch to fall back on yet; so does every other
        // point unless params.ignoreMisses is on). With it on: unlock the
        // alarm, climb clear of whatever's actually there (the classic cause
        // is the probe tip dropping into a via/drilled hole with nothing to
        // touch), and move on instead of losing the whole scan over one hole.
        if (idx === 0 || !params.ignoreMisses) {
          throw new Error(`Щуп не сработал на точке ${idx + 1}/${total} (nom. X${fmt(pt.x)} Y${fmt(pt.y)}) - скан остановлен: ${missErr.message}`);
        }
        await serial.send('$X');
        // Climb a *fixed, relative* amount - never an absolute move built
        // from lastGood.rawZ. [PRB:] position reports are not guaranteed to
        // share a frame with the WCS that G90 positioning commands use (this
        // file already treats that as unsafe to assume for XY - see wpos0's
        // header comment - and Z is no different). Sending rawZ back as an
        // absolute G90 target risks commanding a wildly wrong position if
        // the frames disagree, which reads as exactly the reported symptom:
        // the machine driving continuously in one direction, seemingly
        // without limit, because it's honestly trying to reach a real but
        // nonsensical target - not bounded by any probing search at all - a
        // plain G1 move doesn't stop early for anything short of a hardware
        // limit.
        //
        // A relative climb has no such risk (it only depends on distance,
        // never on which frame a position number was expressed in), and can
        // still be a *fixed* amount rather than a driver of the old climb-
        // forever bug: every point's search now starts from the same known
        // relative elevation (hopHeight above lastGood - see the "back off
        // to the normal hopHeight cruise altitude" step above) and searches
        // the same fixed distance (2*hopHeight, also decoupled from
        // travelHeight - see the same comment), so a failed search always
        // ends at the same known elevation (hopHeight below lastGood)
        // regardless of how many consecutive misses came before. Climbing a
        // fixed (travelHeight + hopHeight) from there always lands at
        // exactly travelHeight above lastGood - no accumulator, no drift,
        // whether this is the first miss in a run or the fifth.
        await serial.send(`G91 G1 Z${fmt(travelHeight + params.hopHeight)} F${fmt(params.probeFeed)}`);
        await serial.send('G90');
        forceSafeApproach = true;
        // Estimate the missing point's height two different ways depending
        // on whether it actually has real neighbours to average:
        //  - genuinely *surrounded* by already-probed points (a triangle of
        //    3 real touches encloses it - typically a point visited late
        //    only because the traversal order happened to save it for last,
        //    with already-measured points on every side) - average them via
        //    the same barycentric interpolation the finished map itself
        //    uses. A sloped/warped patch there is represented properly
        //    instead of flatlining to one borrowed height.
        //  - out past the edge of what's been measured so far (a miss early
        //    in the scan, or right at the boundary of the scanned area,
        //    with nothing known on one side) - there is no real "average of
        //    neighbours" to take, so borrow the last real touch instead of
        //    extrapolating from whatever's merely nearest.
        const known = raw.filter(r => !r.missed);
        let missZ = offsetX != null ? triangleSurroundedZ(known, m.x + offsetX, m.y + offsetY) : null;
        if (missZ == null && lastGood) missZ = lastGood.z;
        if (missZ != null && offsetX != null) {
          raw.push({ x: m.x + offsetX, y: m.y + offsetY, rawZ: z0 + missZ, z: missZ, nomX: pt.x, nomY: pt.y, missed: true });
          callbacks.onMiss && callbacks.onMiss(idx, total, raw[raw.length - 1]);
        } else {
          callbacks.onMiss && callbacks.onMiss(idx, total, pt);
        }
        continue;
      }

      // Anchor the machine's own Z=0 to this touch, the true physical board
      // surface - otherwise Z=0 stays at whatever it was set to before the
      // scan (e.g. a rough manual touch-off, or leftover from an unrelated
      // job), and the exported G-code's programmed cutting depth ends up
      // offset from the real surface by that whole difference, on top of
      // (not fixed by) the height-map's own relative compensation - e.g.
      // milling floats above material everywhere despite a "correct" scan.
      // Only ever done once, right after point 0 (the scan's own Z
      // reference), and only for a fresh scan - never during a re-measure,
      // which must stay anchored to the original scan's existing z0.
      if (idx === 0 && params.zeroZAtFirst) await serial.send('G92 Z0');

      if (idx === 0) {
        if (params.zeroZAtFirst) {
          // G92 above just made this exact touch the new WCS Z=0, so a
          // z0-relative delta already matches that datum: for any later
          // touch, its true post-G92 WPos.z works out to raw MPos.z minus
          // this point's raw MPos.z (G92 defines the new WCO as whatever
          // MPos was at the instant it ran, which is z0 here) - i.e. exactly
          // `probe.z - z0` below. This is the only case where forcing point
          // 0's own delta to 0 is correct - it's what the datum-setting
          // motion just did on the real machine.
          z0 = probeRes.probe.z;
        } else if (params.keepZOrigin) {
          // Opt-in alternative to the plain self-relative default just below:
          // keep the operator's existing WCS Z=0 authoritative instead of
          // re-zeroing to this touch - e.g. it was deliberately pre-set (on
          // this machine, in some other tool) so two independent height-map
          // scans land on one shared absolute datum. [PRB:] always reports in
          // raw MACHINE coordinates, never work coordinates (see serial.js) -
          // so point 0's raw probe.z alone carries no relation to that datum,
          // and self-relative zeroing (the plain-default formula below) would
          // silently discard it, replacing it with an arbitrary "relative to
          // whichever point got probed first" datum instead - the exact
          // symptom of two DIFFERENT physical zero points making otherwise-
          // matching scans disagree by one flat, board-wide offset.
          //
          // Recover the true machine-to-work Z offset empirically instead:
          // the machine hasn't moved since this touch, so a live WPos read
          // right now is a second, independent reading of the identical
          // physical point PRB just reported - the same "didn't move" trick
          // offsetX/offsetY use below, just anchored on "hasn't moved *yet*"
          // rather than "never moved" (Z necessarily changes during its own
          // probe, unlike X/Y, so that variant of the trick isn't available
          // here). This deliberately avoids trusting the firmware's own WCO
          // report to be fresh or even present - see serial.js's note on why
          // that shortcut was abandoned for X/Y after it silently shifted
          // whole scans under some setups.
          //
          // Never used by remeasureSelectedPoints (app.js), which forces this
          // option off along with zeroZAtFirst: its rebase math hard-depends
          // on the plain-default formula below making the re-measured
          // subset's own point 0 read exactly z=0, then shifts the whole
          // subset by the original scan's already-correct sample at that same
          // spot - an absolute WCS z0 here would break that by however much
          // this touch's true height differs from zero.
          const wposAtTouch = await serial.getCurrentWPos();
          z0 = probeRes.probe.z - wposAtTouch.z;
        } else {
          // Plain default: self-relative to this scan's own point 0, same as
          // this codebase always did before keepZOrigin existed. Whatever WCS
          // Z=0 was in effect before the scan is irrelevant here - only the
          // *shape* of the board matters for compensation, not any absolute
          // datum - which is exactly right unless something outside this scan
          // (another tool's scan, a fixed reference) needs to agree with it.
          z0 = probeRes.probe.z;
        }
        // The XY calibration offset: however [PRB:] frames its XY, point 0's
        // must equal wpos0 (see comment above) - subtracting this same
        // constant from every sample (real or a later missed-point stand-in)
        // brings the whole set into work coordinates. Computed here, right
        // after point 0, rather than only at the very end, so a missed
        // point's synthetic entry above can already use it.
        offsetX = probeRes.probe.x - wpos0.x;
        offsetY = probeRes.probe.y - wpos0.y;
      }
      raw.push({ x: probeRes.probe.x, y: probeRes.probe.y, rawZ: probeRes.probe.z, z: probeRes.probe.z - z0, nomX: pt.x, nomY: pt.y });
      lastGood = raw[raw.length - 1];
      callbacks.onProgress && callbacks.onProgress(idx + 1, total, raw[raw.length - 1]);
      prevM = m;
      forceSafeApproach = false;

      // Retract hopHeight above this touch - this is the height the *next*
      // point's XY-only rapid travel happens at, and the search range for
      // its probe is symmetric (+-hopHeight) around this same touch.
      await serial.send(`G91 G1 Z${fmt(params.hopHeight)} F${fmt(params.probeFeed)}`);
      await serial.send('G90');
    }

    const samples = raw.map(s => ({ x: s.x - offsetX, y: s.y - offsetY, z: s.z, rawZ: s.rawZ, nomX: s.nomX, nomY: s.nomY, missed: !!s.missed }));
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
    entityPoints, computeWrapOutline,
    shapeBBox, insideOutline, excludedByHole,
    buildCutSegments, distToCutSegments,
    resamplePathByArcLength, outlineNodes, sampleAlongPath,
    planGrid, serpentineOrder, nearestNeighborOrder, nearestNeighborOrderFromPoints,
    makeInterpolator, makeTriInterpolator, makeIdwInterpolator, triangulateEdges, runScan,
    buildMapXml, downloadMap,
  };
})();
