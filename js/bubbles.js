/* ============================================================
 * bubbles.js — Comic / webtoon speech-bubble detection engine
 * ------------------------------------------------------------
 * Pure functions on RGBA pixel buffers ({data, width, height}).
 * No DOM dependencies, runs in the browser and in Node.js.
 *
 * Pipeline:
 *   1. Binary mask of bubble-fill pixels (white pass + optional
 *      dark pass for black "villain" bubbles).
 *   2. Morphological opening (denoise, separate weak merges).
 *   3. Connected-component labeling (iterative flood fill).
 *   4. Geometric feature extraction per component:
 *      central moments → fitted ellipse IoU, row-width variance,
 *      outline polygon, convex hull, roughness (concavity),
 *      hull ratio (spikiness), sharp-turn fraction, tail
 *      evidence, border-ring ink coverage.
 *   5. Rule-based classification (one of exactly five container
 *      types — every detected bubble gets a usable tag):
 *      NARRATION  – rectangular caption box                → []
 *      SYSTEM     – dark rectangular panel (phone/system)  → {}
 *      SPEECH     – smooth ellipse / any regular bubble    → ""
 *      THOUGHT    – scalloped cloud, often with trail dots → ()
 *      SHOUT      – spiky burst (many sharp outline turns) → ::
 *      plus a `linkedTo` hint on bubbles that overlap the
 *      bubble above them → connector (//) candidates.
 *      There is deliberately no UNKNOWN and no WHISPER: an
 *      unclassifiable container is still a speech bubble, and
 *      a dashed/soft outline is still normal dialogue.
 * ============================================================ */
(function (global) {
  'use strict';

  var TYPE = {
    SPEECH: 'SPEECH',
    THOUGHT: 'THOUGHT',
    SHOUT: 'SHOUT',
    NARRATION: 'NARRATION',
    SYSTEM: 'SYSTEM'
  };

  /* ---------------- mask building ---------------- */

  function buildMask(img, o) {
    var w = img.width, h = img.height, d = img.data;
    var mask = new Uint8Array(w * h);
    var i, p, r, g, b, mx, mn, lum;
    if (o.mode === 'dark') {
      for (p = 0, i = 0; p < mask.length; p++, i += 4) {
        r = d[i]; g = d[i + 1]; b = d[i + 2];
        mx = r > g ? (r > b ? r : b) : (g > b ? g : b);
        mn = r < g ? (r < b ? r : b) : (g < b ? g : b);
        lum = 0.299 * r + 0.587 * g + 0.114 * b;
        if (lum <= o.t && (mx - mn) <= o.chroma) mask[p] = 1;
      }
    } else {
      for (p = 0, i = 0; p < mask.length; p++, i += 4) {
        r = d[i]; g = d[i + 1]; b = d[i + 2];
        mx = r > g ? (r > b ? r : b) : (g > b ? g : b);
        mn = r < g ? (r < b ? r : b) : (g < b ? g : b);
        if (r >= o.t && g >= o.t && b >= o.t && (mx - mn) <= o.chroma) mask[p] = 1;
      }
    }
    return mask;
  }

  // 4-neighbourhood erode / dilate; out-of-bounds treated as
  // "same as centre" so shapes touching the image edge survive
  function erode(mask, w, h, out) {
    var x, y, p, v;
    for (y = 0; y < h; y++) {
      for (x = 0; x < w; x++) {
        p = y * w + x;
        v = mask[p];
        if (!v) { out[p] = 0; continue; }
        if (x > 0 && !mask[p - 1]) v = 0;
        else if (x < w - 1 && !mask[p + 1]) v = 0;
        else if (y > 0 && !mask[p - w]) v = 0;
        else if (y < h - 1 && !mask[p + w]) v = 0;
        out[p] = v;
      }
    }
    return out;
  }
  function dilate(mask, w, h, out) {
    var x, y, p, v;
    for (y = 0; y < h; y++) {
      for (x = 0; x < w; x++) {
        p = y * w + x;
        v = mask[p];
        if (v) { out[p] = 1; continue; }
        if ((x > 0 && mask[p - 1]) || (x < w - 1 && mask[p + 1]) ||
            (y > 0 && mask[p - w]) || (y < h - 1 && mask[p + w])) v = 1;
        out[p] = v;
      }
    }
    return out;
  }
  function opening(mask, w, h, n) {
    if (!n) return mask;
    var a = mask, b = new Uint8Array(w * h), t, i;
    for (i = 0; i < n; i++) {
      erode(a, w, h, b); t = a; a = b; b = t;
      dilate(a, w, h, b); t = a; a = b; b = t;
    }
    return a;
  }

  /* ---------------- connected components ---------------- */

  function labelComponents(mask, w, h) {
    var labels = new Uint32Array(w * h);
    var stack = new Int32Array(w * h);
    var comps = []; // comps[i].id === i + 1
    var nextLabel = 1, x, y, p, sp, q, comp;
    for (p = 0; p < mask.length; p++) {
      if (mask[p] && !labels[p]) {
        comp = {
          id: nextLabel, area: 0,
          minX: w, minY: h, maxX: 0, maxY: 0,
          sumX: 0, sumY: 0, sumX2: 0, sumY2: 0, sumXY: 0,
          rows: [] // {y, min, max} — finalized & sorted after the flood fill
        };
        sp = 0;
        stack[sp++] = p;
        labels[p] = nextLabel;
        while (sp > 0) {
          q = stack[--sp];
          x = q % w; y = (q / w) | 0;
          comp.area++;
          comp.sumX += x; comp.sumY += y;
          comp.sumX2 += x * x; comp.sumY2 += y * y; comp.sumXY += x * y;
          if (x < comp.minX) comp.minX = x;
          if (x > comp.maxX) comp.maxX = x;
          if (y < comp.minY) comp.minY = y;
          if (y > comp.maxY) comp.maxY = y;
          var row = comp.rows[comp.rows.length - 1];
          if (!row || row.y !== y) {
            comp.rows.push({ y: y, min: x, max: x });
          } else {
            if (x < row.min) row.min = x;
            if (x > row.max) row.max = x;
          }
          if (x > 0 && mask[q - 1] && !labels[q - 1]) { labels[q - 1] = nextLabel; stack[sp++] = q - 1; }
          if (x < w - 1 && mask[q + 1] && !labels[q + 1]) { labels[q + 1] = nextLabel; stack[sp++] = q + 1; }
          if (y > 0 && mask[q - w] && !labels[q - w]) { labels[q - w] = nextLabel; stack[sp++] = q - w; }
          if (y < h - 1 && mask[q + w] && !labels[q + w]) { labels[q + w] = nextLabel; stack[sp++] = q + w; }
        }
        // rows were collected in flood-fill discovery order:
        // sort by y and merge duplicate rows into global min/max
        comp.rows.sort(function (a, b) { return a.y - b.y; });
        var merged = [];
        for (var ri = 0; ri < comp.rows.length; ri++) {
          var r = comp.rows[ri], last = merged[merged.length - 1];
          if (last && last.y === r.y) {
            if (r.min < last.min) last.min = r.min;
            if (r.max > last.max) last.max = r.max;
          } else merged.push(r);
        }
        comp.rows = merged;
        comps.push(comp);
        nextLabel++;
      }
    }
    return { labels: labels, comps: comps };
  }

  /* ---------------- geometry helpers ---------------- */

  function convexHull(pts) {
    if (pts.length < 3) return pts.slice();
    pts = pts.slice().sort(function (a, b) { return a[0] - b[0] || a[1] - b[1]; });
    var cross = function (o, a, b) { return (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]); };
    var lower = [], upper = [], i;
    for (i = 0; i < pts.length; i++) {
      while (lower.length >= 2 && cross(lower[lower.length - 2], lower[lower.length - 1], pts[i]) <= 0) lower.pop();
      lower.push(pts[i]);
    }
    for (i = pts.length - 1; i >= 0; i--) {
      while (upper.length >= 2 && cross(upper[upper.length - 2], upper[upper.length - 1], pts[i]) <= 0) upper.pop();
      upper.push(pts[i]);
    }
    lower.pop(); upper.pop();
    return lower.concat(upper);
  }
  function polyPerimeter(hull) {
    var per = 0, i, dx, dy;
    for (i = 0; i < hull.length; i++) {
      var a = hull[i], b = hull[(i + 1) % hull.length];
      dx = b[0] - a[0]; dy = b[1] - a[1];
      per += Math.sqrt(dx * dx + dy * dy);
    }
    return per;
  }
  function polyArea(hull) {
    var s = 0, i, a, b;
    for (i = 0; i < hull.length; i++) {
      a = hull[i]; b = hull[(i + 1) % hull.length];
      s += a[0] * b[1] - b[0] * a[1];
    }
    return Math.abs(s / 2);
  }

  // outline polygon from row extents (fallback only):
  // left side top→bottom, then right side bottom→top
  function outlinePolygon(rows) {
    var pts = [], i, r;
    for (i = 0; i < rows.length; i++) { r = rows[i]; pts.push([r.min, r.y]); }
    for (i = rows.length - 1; i >= 0; i--) { r = rows[i]; pts.push([r.max, r.y]); }
    return pts;
  }

  // Moore-neighbourhood boundary tracing: returns the ordered closed
  // path of boundary pixels. Unlike row extents this captures concave
  // detail on ALL sides (cloud scallops top/bottom included).
  function traceBoundary(comp, labels, w, h) {
    var sx = -1, sy = -1, x, y;
    for (y = comp.minY; y <= comp.maxY && sx < 0; y++) {
      for (x = comp.minX; x <= comp.maxX; x++) {
        if (labels[y * w + x] === comp.id) { sx = x; sy = y; break; }
      }
    }
    if (sx < 0) return [];
    var dirs = [[1, 0], [1, 1], [0, 1], [-1, 1], [-1, 0], [-1, -1], [0, -1], [1, -1]];
    var at = function (xx, yy) {
      if (xx < 0 || yy < 0 || xx >= w || yy >= h) return false;
      return labels[yy * w + xx] === comp.id;
    };
    var path = [[sx, sy]];
    var px = sx, py = sy;
    var bdir = 4; // start the scan looking W of the start pixel
    var guard = 0, maxGuard = 8 * (comp.maxX - comp.minX + comp.maxY - comp.minY + 16) + 1000;
    while (guard++ < maxGuard) {
      var found = -1, i, d;
      for (i = 0; i < 8; i++) {
        d = (bdir + i) % 8;
        if (at(px + dirs[d][0], py + dirs[d][1])) { found = d; break; }
      }
      if (found < 0) break; // isolated single pixel
      var nx = px + dirs[found][0], ny = py + dirs[found][1];
      if (nx === sx && ny === sy) break; // loop closed
      path.push([nx, ny]);
      bdir = (found + 6) % 8; // resume scanning from behind the move
      px = nx; py = ny;
    }
    return path;
  }

  // Radial prominence peaks: divide the outline into angular bins
  // (5° each) around the centroid, take the max radius per bin, then
  // count local maxima that stand out by >= 4.5% of the mean radius.
  // Scale-invariant bump counter: thought clouds have 6+ bumps, a
  // speech ellipse (+tail) has 2-3, a rounded rectangle 4.
  function radialPeaks(outline, cx, cy) {
    var NB = 72;
    var bins = new Float32Array(NB), seen = new Uint8Array(NB);
    var i, dx, dy, r, b, sumR = 0;
    for (i = 0; i < outline.length; i++) {
      dx = outline[i][0] - cx; dy = outline[i][1] - cy;
      r = Math.sqrt(dx * dx + dy * dy);
      sumR += r;
      b = Math.floor(((Math.atan2(dy, dx) + Math.PI) / (2 * Math.PI)) * NB) % NB;
      if (r > bins[b]) bins[b] = r;
      seen[b] = 1;
    }
    if (sumR <= 0) return 0;
    var meanR = sumR / outline.length;
    var filled = new Float32Array(NB);
    for (i = 0; i < NB; i++) {
      if (seen[i]) { filled[i] = bins[i]; continue; }
      var best = -1;
      for (var d = 1; d < NB && best < 0; d++) {
        var l = (i - d + NB) % NB, rr = (i + d) % NB;
        if (seen[l]) { best = filled[l]; break; }
        if (seen[rr]) { best = filled[rr]; break; }
      }
      filled[i] = best < 0 ? meanR : best;
    }
    var minProm = 0.045 * meanR;
    var peaks = 0, k, j;
    for (i = 0; i < NB; i++) {
      var v = filled[i], isMax = true;
      for (k = -2; k <= 2; k++) {
        if (k === 0) continue;
        var nb = filled[(i + k + NB) % NB];
        if (nb > v || (nb === v && k < 0)) { isMax = false; break; }
      }
      if (!isMax) continue;
      var leftMin = v, rightMin = v;
      for (j = 1; j <= 6; j++) {
        leftMin = Math.min(leftMin, filled[(i - j + NB) % NB]);
        rightMin = Math.min(rightMin, filled[(i + j + NB) % NB]);
      }
      if (v - leftMin >= minProm && v - rightMin >= minProm) peaks++;
    }
    return peaks;
  }

  // Turn statistics on a chord-resampled outline: absolute count of
  // sharp turns (shout spikes), fraction of sharp turns, and the number
  // of curvature SIGN changes (cloud scallops alternate convex bumps
  // with concave notches; ellipses/rects keep one sign).
  function turnStats(poly, minSeg) {
    var n = poly.length;
    if (n < 8) return { sharp: 0, changes: 0, frac: 0 };
    var pts = [], consumed = 0, i = 0;
    while (consumed < n) {
      var cur = poly[i];
      var acc = 0, prev = cur, j = i, steps = 0;
      while (steps < n - consumed) {
        j = (j + 1) % n;
        steps++;
        var p = poly[j];
        acc += Math.abs(p[0] - prev[0]) + Math.abs(p[1] - prev[1]);
        prev = p;
        if (acc >= minSeg) break;
      }
      pts.push(cur);
      consumed += steps;
      if (acc < minSeg) break;
      i = j;
    }
    if (pts.length < 6) return { sharp: 0, changes: 0, frac: 0 };
    var dirs = [];
    for (var k = 0; k < pts.length; k++) {
      var a = pts[k], b = pts[(k + 1) % pts.length];
      dirs.push([b[0] - a[0], b[1] - a[1]]);
    }
    var sharp = 0, changes = 0, events = 0, turns = 0, lastSign = 0, runSign = 0, runLen = 0, lastSharpSign = 0, m;
    for (m = 0; m < dirs.length; m++) {
      var u = dirs[m], v = dirs[(m + 1) % dirs.length];
      var nu = Math.sqrt(u[0] * u[0] + u[1] * u[1]);
      var nv = Math.sqrt(v[0] * v[0] + v[1] * v[1]);
      if (nu < 1e-6 || nv < 1e-6) continue;
      var dot = u[0] * v[0] + u[1] * v[1];
      var ang = Math.acos(Math.max(-1, Math.min(1, dot / (nu * nv))));
      var cross = u[0] * v[1] - u[1] * v[0];
      turns++;
      if (ang > 0.45) {
        sharp++;
        // spike events: sharp turns alternating convex/concave. One
        // speech tail yields 1-3 events; a burst bubble yields 2 per spike.
        var es = cross > 0 ? 1 : -1;
        if (es !== lastSharpSign) { events++; lastSharpSign = es; }
      }
      // Scallop detection: gentle-but-significant curvature, tracked in
      // runs. A genuine scallop arc produces several same-sign turns
      // before flipping; isolated noise turns never form runs and are
      // ignored. Sharp jags (speech tails) are excluded entirely.
      if (ang > 0.12 && ang <= 0.45) {
        var s = cross > 0 ? 1 : -1;
        if (s === runSign) {
          runLen++;
        } else {
          if (runSign !== 0 && runLen >= 2) changes++;
          runSign = s; runLen = 1;
        }
        lastSign = s;
      }
    }
    if (runSign !== 0 && runLen >= 2) changes++; // closing run
    return { sharp: sharp, events: events, changes: changes, frac: turns > 4 ? sharp / turns : 0 };
  }

  // Chord-smoothed perimeter: raw pixel-traced paths overestimate
  // diagonal edges (staircasing); resampling to ~minSeg chords removes
  // the bias while preserving scallops and spikes larger than minSeg.
  function smoothPerimeter(path, minSeg) {
    var n = path.length;
    if (n < 4) return polyPerimeter(path);
    var per = 0, consumed = 0, i = 0, px = path[0][0], py = path[0][1];
    while (consumed < n) {
      var acc = 0, prevX = px, prevY = py, j = i, steps = 0;
      while (steps < n - consumed) {
        j = (j + 1) % n;
        steps++;
        acc += Math.abs(path[j][0] - prevX) + Math.abs(path[j][1] - prevY);
        prevX = path[j][0]; prevY = path[j][1];
        if (acc >= minSeg) break;
      }
      per += Math.sqrt((prevX - px) * (prevX - px) + (prevY - py) * (prevY - py));
      consumed += steps;
      if (acc < minSeg) break;
      px = prevX; py = prevY; i = j;
    }
    return per;
  }

  /* ---------------- feature extraction ---------------- */

  function features(comp, labels, w, h) {
    var a = comp.area;
    var cx = comp.sumX / a, cy = comp.sumY / a;
    var mu20 = comp.sumX2 / a - cx * cx;
    var mu02 = comp.sumY2 / a - cy * cy;
    var mu11 = comp.sumXY / a - cx * cy;
    var common = Math.sqrt(Math.max(0, (mu20 - mu02) * (mu20 - mu02) + 4 * mu11 * mu11));
    var l1 = (mu20 + mu02 + common) / 2;
    var l2 = (mu20 + mu02 - common) / 2;
    if (l1 < 1e-6) l1 = 1e-6;
    if (l2 < 1e-6) l2 = 1e-6;
    var axisA = 2 * Math.sqrt(l1); // semi-major (moments are area-normalized)
    var axisB = 2 * Math.sqrt(l2); // semi-minor
    var theta = 0.5 * Math.atan2(2 * mu11, mu20 - mu02);
    var cosT = Math.cos(theta), sinT = Math.sin(theta);

    var bw = comp.maxX - comp.minX + 1, bh = comp.maxY - comp.minY + 1;
    var inter = 0, union = 0, outside = 0, ox = 0, oy = 0, oxx = 0, oyy = 0;
    var x, y, p, u, v, e;
    for (y = comp.minY; y <= comp.maxY; y++) {
      for (x = comp.minX; x <= comp.maxX; x++) {
        p = y * w + x;
        u = (x - cx) * cosT + (y - cy) * sinT;
        v = -(x - cx) * sinT + (y - cy) * cosT;
        e = (u * u) / (axisA * axisA) + (v * v) / (axisB * axisB);
        var inEll = e <= 1.08; // tolerance for anti-aliased edges
        var inComp = labels[p] === comp.id;
        if (inEll || inComp) union++;
        if (inEll && inComp) inter++;
        if (inComp && e > 1.25) { // well outside the ellipse → tail / spike candidate
          outside++;
          ox += x; oy += y; oxx += x * x; oyy += y * y;
        }
      }
    }
    var ellipseIoU = union > 0 ? inter / union : 0;

    // outside-pixel directional clustering (tail evidence)
    var tailScore = 0;
    if (outside > a * 0.005 && outside < a * 0.35) {
      var mox = ox / outside, moy = oy / outside;
      var dx = mox - cx, dy = moy - cy;
      var mDist = Math.sqrt(dx * dx + dy * dy);
      var spread = Math.sqrt(Math.max(0, oxx / outside - mox * mox) + Math.max(0, oyy / outside - moy * moy));
      if (mDist > axisB * 0.25 && spread < mDist * 1.9) tailScore = Math.min(1, mDist / (axisB + 1));
    }

    // --- row width stats (rectangularity)
    var i, sumW = 0, sumW2 = 0, n = comp.rows.length;
    for (i = 0; i < n; i++) sumW += comp.rows[i].max - comp.rows[i].min + 1;
    var meanW = sumW / n;
    for (i = 0; i < n; i++) { var dw = comp.rows[i].max - comp.rows[i].min + 1 - meanW; sumW2 += dw * dw; }
    var widthVar = meanW > 0 ? Math.sqrt(sumW2 / n) / meanW : 1;
    var fillRatio = a / (bw * bh);

    // --- outline / hull metrics (true traced boundary)
    var outline = traceBoundary(comp, labels, w, h);
    if (outline.length < 8) outline = outlinePolygon(comp.rows);
    var perim = smoothPerimeter(outline, 3);
    var hull = convexHull(outline);
    var hullPer = polyPerimeter(hull);
    var hullAr = polyArea(hull);
    var roughness = hullPer > 0 ? perim / hullPer : 1;   // concavity (thought scallops)
    var hullRatio = a > 0 ? hullAr / a : 1;             // spikiness (shout)
    var ts = turnStats(outline, 10);
    var sharpCount = ts.sharp, spikeEvents = ts.events, scallops = ts.changes, sharpFrac = ts.frac;
    var peaks = radialPeaks(outline, cx, cy);
    var ellPer = Math.PI * (3 * (axisA + axisB) - Math.sqrt((3 * axisA + axisB) * (axisA + 3 * axisB)));
    var spikiness = ellPer > 0 ? hullPer / ellPer : 1;

    return {
      cx: cx, cy: cy, bw: bw, bh: bh,
      axisA: axisA, axisB: axisB, theta: theta,
      ellipseIoU: ellipseIoU, fillRatio: fillRatio, widthVar: widthVar,
      perim: perim, hullPer: hullPer, hullAr: hullAr,
      roughness: roughness, hullRatio: hullRatio,
      sharpCount: sharpCount, spikeEvents: spikeEvents,
      scallops: scallops, sharpFrac: sharpFrac, peaks: peaks,
      tailScore: tailScore, outline: outline
    };
  }

  // Fraction of outline boundary with an ink stroke just outside it,
  // probed along the LOCAL outline normal (derived from neighbouring
  // outline points, not the centroid — radial probes miss thin ink on
  // eccentric ellipses). Low value on a smooth shape ⇒ dashed outline
  // (whisper); near-zero everywhere ⇒ not an inked bubble at all.
  function borderInkCoverage(comp, f, labels, w, h, img, darkMode, inkThreshold) {
    var outline = f.outline;
    var step = Math.max(1, Math.floor(outline.length / 400));
    var hitCount = 0, tot = 0, i, j, r, s;
    var d = img.data;
    var lum = function (p) { return 0.299 * d[p * 4] + 0.587 * d[p * 4 + 1] + 0.114 * d[p * 4 + 2]; };
    for (i = step; i < outline.length - step; i += step) {
      var pt = outline[i];
      var a = outline[i - step], b = outline[i + step];
      var tx = b[0] - a[0], ty = b[1] - a[1];
      var tl = Math.sqrt(tx * tx + ty * ty) || 1;
      tx /= tl; ty /= tl;
      var nx = -ty, ny = tx;
      if (nx * (pt[0] - f.cx) + ny * (pt[1] - f.cy) < 0) { nx = -nx; ny = -ny; }
      tot++;
      var hit = false;
      for (r = 2; r <= 7 && !hit; r += 2) {
        for (s = -1; s <= 1 && !hit; s++) {
          var x = Math.round(pt[0] + nx * r + tx * s);
          var y = Math.round(pt[1] + ny * r + ty * s);
          if (x < 0 || y < 0 || x >= w || y >= h) continue;
          var q = y * w + x;
          if (labels[q] === comp.id) continue; // still inside the fill
          if (darkMode) { if (lum(q) > 175) hit = true; }
          else { if (lum(q) < inkThreshold) hit = true; }
        }
      }
      if (hit) hitCount++;
    }
    return tot > 0 ? hitCount / tot : 0;
  }

  // classic ray-casting point-in-polygon
  function pointInPoly(x, y, poly) {
    var inside = false, i, j;
    for (i = 0, j = poly.length - 1; i < poly.length; j = i++) {
      var xi = poly[i][0], yi = poly[i][1], xj = poly[j][0], yj = poly[j][1];
      if (((yi > y) !== (yj > y)) && (x < (xj - xi) * (y - yi) / (yj - yi) + xi)) inside = !inside;
    }
    return inside;
  }

  /* ---------------- classification ---------------- */

  function classify(f, cov, extra) {
    extra = extra || {};

    // Rectangularity: near-constant row width + solid fill. An
    // ellipse/circle always has widthVar > 0.2 (row width sweeps
    // from 0 at the poles to max at the equator), so this cleanly
    // separates boxes from bubbles.
    var rectLike = f.widthVar < 0.07 && f.fillRatio > 0.68 && f.hullRatio < 1.15;
    var type, confidence;

    if (extra.dark && rectLike) {
      // dark rectangular card → phone / system panel  {}
      type = 'SYSTEM';
      confidence = Math.min(0.95, 0.5 + f.fillRatio * 0.45);
    } else if (!extra.dark && rectLike && f.hullRatio < 1.10) {
      // white rectangular caption box  []
      type = 'NARRATION';
      confidence = Math.min(0.95, 0.4 + f.fillRatio * 0.5);
    } else if ((f.spikeEvents >= 8 && f.hullRatio > 1.22) ||
               (f.sharpCount >= 12 && f.hullRatio > 1.1)) {
      // burst of sharp turns: many alternating protrusions + a
      // spiky silhouette, OR a wavy-edged burst whose jaggedness
      // shows in raw sharp-turn count (hand-drawn scream quads)
      type = 'SHOUT';
      confidence = Math.max(0.3, Math.min(0.99, f.spikeEvents / 18));
    } else if ((f.peaks >= 6 && f.scallops >= 3 && f.roughness > 1.02) ||
               (extra.dots >= 2 && f.roughness > 1.07)) {
      // 6+ radial bumps, scallop curvature runs AND a non-convex
      // outline (hexagons share the peak count but are perfectly
      // convex), or trail-dot confirmation  ()
      type = 'THOUGHT';
      confidence = Math.max(0.3, Math.min(0.99, 0.3 + f.peaks * 0.06 + (extra.dots ? 0.1 : 0)));
    } else {
      // Everything else with an inked border is a speech bubble:
      // smooth ellipses, phone-call hexagons, dashed-outline
      // (whisper) bubbles, hand-drawn lumps. Never "unknown".
      type = 'SPEECH';
      confidence = Math.max(0.35, Math.min(0.99,
        (Math.max(f.ellipseIoU, 0.6) - 0.55) / 0.4 + (f.tailScore > 0.25 ? 0.15 : 0)));
    }
    return { type: type, confidence: confidence };
  }

  /* ---------------- main entry ---------------- */

  // img: {data, width, height} RGBA (Uint8ClampedArray / Uint8Array)
  function detectBubbles(img, opts) {
    opts = opts || {};
    var o = {
      fillThreshold: opts.fillThreshold != null ? opts.fillThreshold : 202,
      chromaMax: opts.chromaMax != null ? opts.chromaMax : 36,
      darkThreshold: opts.darkThreshold != null ? opts.darkThreshold : 62,
      detectDark: opts.detectDark !== false,
      opening: opts.opening != null ? opts.opening : 1,
      minArea: opts.minArea != null ? opts.minArea : 1000,
      maxAreaRatio: opts.maxAreaRatio != null ? opts.maxAreaRatio : 0.40,
      requireInkBorder: opts.requireInkBorder !== false,
      inkThreshold: opts.inkThreshold != null ? opts.inkThreshold : 150,
      minBorderFrac: opts.minBorderFrac != null ? opts.minBorderFrac : 0.20
    };
    var w = img.width, h = img.height, total = w * h;
    var out = { width: w, height: h, bubbles: [], labels: null, labelToBubble: null, stats: {} };

    var passes = [{ mode: 'white', t: o.fillThreshold, chroma: o.chromaMax, dark: false }];
    if (o.detectDark) passes.push({ mode: 'dark', t: o.darkThreshold, chroma: 55, dark: true });

    var keeps = [];       // {comp, f, cov, dark}
    var dotCands = [];    // candidate trail-dot features (white pass)
    var bestLabels = null;

    for (var pi = 0; pi < passes.length; pi++) {
      var pass = passes[pi];
      var mask = buildMask(img, pass);
      mask = opening(mask, w, h, o.opening);
      var lc = labelComponents(mask, w, h);
      if (!pass.dark) bestLabels = lc.labels;

      var i, comp, f;
      for (i = 0; i < lc.comps.length; i++) {
        comp = lc.comps[i];
        if (comp.area < o.minArea || comp.area > o.maxAreaRatio * total) continue;
        var bw = comp.maxX - comp.minX + 1, bh = comp.maxY - comp.minY + 1;
        var aspect = bw / bh;
        if (aspect < 0.12 || aspect > 9) continue;
        // gutter / page background: spanning opposite edges or 3+ edges
        var touchL = comp.minX <= 1, touchR = comp.maxX >= w - 2;
        var touchT = comp.minY <= 1, touchB = comp.maxY >= h - 2;
        var touches = (touchL ? 1 : 0) + (touchR ? 1 : 0) + (touchT ? 1 : 0) + (touchB ? 1 : 0);
        if ((touchL && touchR) || (touchT && touchB) || touches >= 3) continue;

        f = features(comp, lc.labels, w, h);
        if (pass.dark) {
          // dark pass: black speech bubbles AND dark rectangular
          // system/phone panels. Ellipses stay speech; the rect gate
          // is loose because text holes punch fillRatio down.
          if (f.ellipseIoU < 0.68 || f.fillRatio < 0.35) continue;
        } else {
          // solid containers only: an ellipse fills ≥ π/4 ≈ 0.79 of
          // its box, rects ~0.95 — artwork blobs are irregular.
          // Spiky shout bursts legitimately have a low fill ratio —
          // strong spike evidence overrides the solidity gate.
          var shouty = (f.spikeEvents >= 8 && f.hullRatio > 1.2) ||
                       (f.sharpCount >= 12 && f.hullRatio > 1.1);
          if (f.fillRatio < 0.55 && !shouty) continue;
          var cov0 = borderInkCoverage(comp, f, lc.labels, w, h, img, false, o.inkThreshold);
          if (o.requireInkBorder && cov0 < o.minBorderFrac) continue;
          keeps.push({ comp: comp, f: f, cov: cov0, dark: false });
          continue;
        }
        var covD = borderInkCoverage(comp, f, lc.labels, w, h, img, true, o.inkThreshold);
        keeps.push({ comp: comp, f: f, cov: covD, dark: true });
      }

      // thought-trail dot candidates (white pass only):
      // small near-circular comps
      if (!pass.dark) {
        for (i = 0; i < lc.comps.length; i++) {
          comp = lc.comps[i];
          if (comp.area < 24 || comp.area > 2600) continue;
          var df = features(comp, lc.labels, w, h);
          if (df.ellipseIoU > 0.80 && df.axisA / df.axisB < 1.5) dotCands.push(df);
        }
      }
    }

    // Filter dot candidates. Two impostors look like trail dots:
    //  - light text glyphs inside a dark bubble (inside a dark keep's bbox)
    //  - letter counters such as the inside of an "O" (inside a white
    //    bubble's outline polygon)
    // Real trail dots sit OUTSIDE every bubble.
    var validDots = dotCands.filter(function (df) {
      var i, c;
      for (i = 0; i < keeps.length; i++) {
        c = keeps[i].comp;
        if (keeps[i].dark) {
          if (df.cx > c.minX && df.cx < c.maxX && df.cy > c.minY && df.cy < c.maxY) return false;
        } else if (pointInPoly(df.cx, df.cy, keeps[i].f.outline)) {
          return false;
        }
      }
      return true;
    });

    // Attribute each valid dot to its NEAREST cloud-shaped candidate
    // (roughness > 1.03, white) so dots trailing a cloud don't boost a
    // nearby speech bubble.
    var dotCounts = new Array(keeps.length).fill(0);
    for (var di = 0; di < validDots.length; di++) {
      var dot = validDots[di], bestIdx = -1, bestDist = Infinity;
      for (var ki2 = 0; ki2 < keeps.length; ki2++) {
        var kk = keeps[ki2];
        if (kk.dark || kk.f.roughness <= 1.03) continue;
        var ddx = dot.cx - kk.f.cx, ddy = dot.cy - kk.f.cy;
        var dist = Math.sqrt(ddx * ddx + ddy * ddy);
        if (dist < bestDist) { bestDist = dist; bestIdx = ki2; }
      }
      if (bestIdx < 0) continue;
      var diag2 = Math.sqrt(keeps[bestIdx].f.bw * keeps[bestIdx].f.bw +
                            keeps[bestIdx].f.bh * keeps[bestIdx].f.bh);
      if (bestDist < diag2 * 0.75 + 90) dotCounts[bestIdx]++;
    }

    var allBubbles = [];
    for (var ki = 0; ki < keeps.length; ki++) {
      var k = keeps[ki], d = dotCounts[ki], j;
      var cls = classify(k.f, k.cov, { dots: d, dark: k.dark });
      var poly = k.f.outline;
      var mstep = Math.max(1, Math.floor(poly.length / 240));
      var npoly = [];
      for (j = 0; j < poly.length; j += mstep) npoly.push([poly[j][0] / w, poly[j][1] / h]);
      allBubbles.push({
        x: k.comp.minX / w, y: k.comp.minY / h,
        w: k.f.bw / w, h: k.f.bh / h,
        cx: k.f.cx / w, cy: k.f.cy / h,
        polygon: npoly,
        type: cls.type, confidence: cls.confidence,
        coverage: k.cov,
        dark: k.dark,
        labelId: k.comp.id,
        debug: {
          ellipseIoU: +f2(k.f.ellipseIoU), roughness: +f2(k.f.roughness),
          hullRatio: +f2(k.f.hullRatio), sharpCount: k.f.sharpCount,
          spikeEvents: k.f.spikeEvents, scallops: k.f.scallops, peaks: k.f.peaks, sharpFrac: +f2(k.f.sharpFrac),
          fillRatio: +f2(k.f.fillRatio), widthVar: +f2(k.f.widthVar),
          tailScore: +f2(k.f.tailScore), dots: d, area: k.comp.area
        },
        detW: w, detH: h
      });
    }

    // prune dark bubbles that mostly overlap a white bubble
    // (that is the ink artwork inside a white bubble, not a black bubble)
    var whites = allBubbles.filter(function (b) { return !b.dark; });
    var darks = allBubbles.filter(function (b) { return b.dark; });
    var prunedDarks = darks.filter(function (db) {
      for (var i = 0; i < whites.length; i++) {
        var wb = whites[i];
        var ix = Math.max(0, Math.min(db.x + db.w, wb.x + wb.w) - Math.max(db.x, wb.x));
        var iy = Math.max(0, Math.min(db.y + db.h, wb.y + wb.h) - Math.max(db.y, wb.y));
        var inter = (ix * iy) / (db.w * db.h);
        if (inter > 0.55) return false;
      }
      return true;
    });

    var finalBubbles = whites.concat(prunedDarks);
    finalBubbles.sort(function (a, b) { return a.cy - b.cy; });

    // Connector (//) candidates: a bubble that overlaps — or shares an
    // ink edge with — the bubble ABOVE it is usually the same
    // speaker's second, linked bubble (balon penghubung). Mark the
    // lower one with the index of its partner.
    for (var bi2 = 0; bi2 < finalBubbles.length; bi2++) {
      var lo = finalBubbles[bi2];
      for (var bi3 = 0; bi3 < bi2; bi3++) {
        var up = finalBubbles[bi3];
        var ix = Math.max(0, Math.min(lo.x + lo.w, up.x + up.w) - Math.max(lo.x, up.x));
        var iy = Math.max(0, Math.min(lo.y + lo.h, up.y + up.h) - Math.max(lo.y, up.y));
        var interA = (ix * iy) / Math.min(lo.w * lo.h, up.w * up.h);
        var vSep = lo.cy - up.cy;
        var minH = Math.min(lo.h, up.h);
        // vertical gap between the boxes (0 when they overlap): a
        // shared ink edge leaves only a hairline gap
        var gap = Math.max(0, Math.max(lo.y - (up.y + up.h), up.y - (lo.y + lo.h)));
        var ox = ix / Math.min(lo.w, up.w);
        if (vSep > 0.12 * minH &&
            (interA > 0.14 || (ox > 0.3 && gap < 0.08 * minH))) {
          lo.linkedTo = bi3;
        }
      }
    }

    // label → bubble index map (white pass labels only)
    var labelToBubble = new Map();
    for (var bi = 0; bi < finalBubbles.length; bi++) {
      if (!finalBubbles[bi].dark) labelToBubble.set(finalBubbles[bi].labelId, bi);
    }

    out.bubbles = finalBubbles;
    out.labels = bestLabels;
    out.labelToBubble = labelToBubble;
    out.stats = { white: whites.length, dark: prunedDarks.length };
    return out;
  }

  // find which bubble (if any) contains a point, using the detection label
  // mask; px/py in detection-space pixels. Returns bubble index or -1.
  function bubbleAt(det, px, py) {
    if (!det || !det.labels) return -1;
    var x = Math.round(px), y = Math.round(py);
    if (x < 0 || y < 0 || x >= det.width || y >= det.height) return -1;
    var id = det.labels[y * det.width + x];
    if (id) {
      var bi = det.labelToBubble ? det.labelToBubble.get(id) : undefined;
      if (bi !== undefined) return bi;
    }
    // dark bubbles are not in the white label mask → bbox fallback
    for (var i = 0; i < det.bubbles.length; i++) {
      var b = det.bubbles[i];
      if (!b.dark) continue;
      if (px >= b.x * det.width && px <= (b.x + b.w) * det.width &&
          py >= b.y * det.height && py <= (b.y + b.h) * det.height) return i;
    }
    return -1;
  }

  function f2(v) { return Math.round(v * 1000) / 1000; }

  var api = { detectBubbles: detectBubbles, bubbleAt: bubbleAt, TYPE: TYPE,
              _turnStats: turnStats, _outlinePolygon: outlinePolygon, _traceBoundary: traceBoundary,
              _internals: { buildMask: buildMask, opening: opening,
                            labelComponents: labelComponents, features: features,
                            borderInkCoverage: borderInkCoverage, classify: classify } };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else global.Bubbles = api;
})(typeof self !== 'undefined' ? self : globalThis);
