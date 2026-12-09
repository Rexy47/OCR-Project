// bubbles.dart — comic / webtoon speech-bubble detection engine.
//
// Faithful port of js/bubbles.js (pure functions on RGBA pixel buffers,
// no UI dependencies, safe to run inside a background isolate):
//   1. Binary mask of bubble-fill pixels (white pass + optional dark
//      pass for black "villain" bubbles).
//   2. Morphological opening (denoise, separate weak merges).
//   3. Connected-component labeling (iterative flood fill).
//   4. Geometric features per component: central moments → fitted
//      ellipse IoU, row-width variance, traced outline polygon, convex
//      hull, roughness, hull ratio, sharp turns, radial bumps, tail
//      evidence, border-ring ink coverage.
//   5. Rule-based classification into exactly five container types:
//      NARRATION []  SYSTEM “”  SPEECH “”  THOUGHT ()  SHOUT :: (+dark)
import 'dart:math' as math;
import 'dart:typed_data';

class PixelImage {
  final Uint8List data; // RGBA
  final int width;
  final int height;
  PixelImage(this.data, this.width, this.height);
}

class RowExtent {
  int y, min, max;
  RowExtent(this.y, this.min, this.max);
}

class BubbleComp {
  int id;
  int area = 0;
  int minX, minY, maxX, maxY;
  int sumX = 0, sumY = 0, sumX2 = 0, sumY2 = 0, sumXY = 0;
  List<RowExtent> rows = [];
  BubbleComp(this.id, int w, int h)
      : minX = w,
        minY = h,
        maxX = 0,
        maxY = 0;
}

class LabeledComponents {
  final Uint32List labels;
  final List<BubbleComp> comps; // comps[i].id === i + 1
  LabeledComponents(this.labels, this.comps);
}

class Features {
  double cx, cy, bw, bh;
  double axisA, axisB, theta;
  double ellipseIoU, fillRatio, widthVar;
  double perim, hullPer, hullAr;
  double roughness, hullRatio;
  int sharpCount, spikeEvents, scallops;
  double sharpFrac;
  int peaks;
  double tailScore;
  List<List<double>> outline; // [[x, y], ...]
  Features({
    required this.cx,
    required this.cy,
    required this.bw,
    required this.bh,
    required this.axisA,
    required this.axisB,
    required this.theta,
    required this.ellipseIoU,
    required this.fillRatio,
    required this.widthVar,
    required this.perim,
    required this.hullPer,
    required this.hullAr,
    required this.roughness,
    required this.hullRatio,
    required this.sharpCount,
    required this.spikeEvents,
    required this.scallops,
    required this.sharpFrac,
    required this.peaks,
    required this.tailScore,
    required this.outline,
  });
}

class DetectedBubble {
  // normalized (0..1) geometry
  double x, y, w, h, cx, cy;
  List<List<double>> polygon;
  String type; // SPEECH / THOUGHT / SHOUT / NARRATION / SYSTEM
  double confidence;
  double coverage;
  bool dark;
  int labelId;
  int? linkedTo; // index of the bubble above this one (connector hint)
  DetectedBubble({
    required this.x,
    required this.y,
    required this.w,
    required this.h,
    required this.cx,
    required this.cy,
    required this.polygon,
    required this.type,
    required this.confidence,
    required this.coverage,
    required this.dark,
    required this.labelId,
  });
}

class DetectionResult {
  final int width;
  final int height;
  final List<DetectedBubble> bubbles;
  final Uint32List? labels; // white-pass label mask
  final Map<int, int> labelToBubble; // label id → bubble index
  DetectionResult(this.width, this.height, this.bubbles, this.labels, this.labelToBubble);
}

class DetectOptions {
  int fillThreshold;
  int chromaMax;
  int darkThreshold;
  bool detectDark;
  int opening;
  int minArea;
  double maxAreaRatio;
  bool requireInkBorder;
  int inkThreshold;
  double minBorderFrac;
  DetectOptions({
    this.fillThreshold = 202,
    this.chromaMax = 36,
    this.darkThreshold = 62,
    this.detectDark = true,
    this.opening = 1,
    this.minArea = 1000,
    this.maxAreaRatio = 0.40,
    this.requireInkBorder = true,
    this.inkThreshold = 150,
    this.minBorderFrac = 0.20,
  });
}

// ------------------------------------------------------------ mask

Uint8List buildMask(PixelImage img, String mode, int t, int chroma) {
  final w = img.width, h = img.height, d = img.data;
  final mask = Uint8List(w * h);
  var i = 0;
  for (var p = 0; p < mask.length; p++, i += 4) {
    final r = d[i], g = d[i + 1], b = d[i + 2];
    final mx = r > g ? (r > b ? r : b) : (g > b ? g : b);
    final mn = r < g ? (r < b ? r : b) : (g < b ? g : b);
    if (mode == 'dark') {
      final lum = 0.299 * r + 0.587 * g + 0.114 * b;
      if (lum <= t && (mx - mn) <= chroma) mask[p] = 1;
    } else {
      if (r >= t && g >= t && b >= t && (mx - mn) <= chroma) mask[p] = 1;
    }
  }
  return mask;
}

// 4-neighbourhood erode / dilate; out-of-bounds treated as "same as
// centre" so shapes touching the image edge survive.
void erode(Uint8List mask, int w, int h, Uint8List out) {
  for (var y = 0; y < h; y++) {
    for (var x = 0; x < w; x++) {
      final p = y * w + x;
      var v = mask[p];
      if (v == 0) {
        out[p] = 0;
        continue;
      }
      if (x > 0 && mask[p - 1] == 0) {
        v = 0;
      } else if (x < w - 1 && mask[p + 1] == 0) {
        v = 0;
      } else if (y > 0 && mask[p - w] == 0) {
        v = 0;
      } else if (y < h - 1 && mask[p + w] == 0) {
        v = 0;
      }
      out[p] = v;
    }
  }
}

void dilate(Uint8List mask, int w, int h, Uint8List out) {
  for (var y = 0; y < h; y++) {
    for (var x = 0; x < w; x++) {
      final p = y * w + x;
      var v = mask[p];
      if (v != 0) {
        out[p] = 1;
        continue;
      }
      if ((x > 0 && mask[p - 1] != 0) ||
          (x < w - 1 && mask[p + 1] != 0) ||
          (y > 0 && mask[p - w] != 0) ||
          (y < h - 1 && mask[p + w] != 0)) {
        v = 1;
      }
      out[p] = v;
    }
  }
}

Uint8List opening(Uint8List mask, int w, int h, int n) {
  if (n == 0) return mask;
  var a = mask;
  var b = Uint8List(w * h);
  for (var i = 0; i < n; i++) {
    erode(a, w, h, b);
    var t = a;
    a = b;
    b = t;
    dilate(a, w, h, b);
    t = a;
    a = b;
    b = t;
  }
  return a;
}

// ------------------------------------------------- connected components

LabeledComponents labelComponents(Uint8List mask, int w, int h) {
  final labels = Uint32List(w * h);
  final stack = Int32List(w * h);
  final comps = <BubbleComp>[];
  var nextLabel = 1;
  for (var p = 0; p < mask.length; p++) {
    if (mask[p] != 0 && labels[p] == 0) {
      final comp = BubbleComp(nextLabel, w, h);
      var sp = 0;
      stack[sp++] = p;
      labels[p] = nextLabel;
      while (sp > 0) {
        final q = stack[--sp];
        final x = q % w;
        final y = q ~/ w;
        comp.area++;
        comp.sumX += x;
        comp.sumY += y;
        comp.sumX2 += x * x;
        comp.sumY2 += y * y;
        comp.sumXY += x * y;
        if (x < comp.minX) comp.minX = x;
        if (x > comp.maxX) comp.maxX = x;
        if (y < comp.minY) comp.minY = y;
        if (y > comp.maxY) comp.maxY = y;
        if (comp.rows.isNotEmpty && comp.rows.last.y == y) {
          final row = comp.rows.last;
          if (x < row.min) row.min = x;
          if (x > row.max) row.max = x;
        } else {
          comp.rows.add(RowExtent(y, x, x));
        }
        if (x > 0 && mask[q - 1] != 0 && labels[q - 1] == 0) {
          labels[q - 1] = nextLabel;
          stack[sp++] = q - 1;
        }
        if (x < w - 1 && mask[q + 1] != 0 && labels[q + 1] == 0) {
          labels[q + 1] = nextLabel;
          stack[sp++] = q + 1;
        }
        if (y > 0 && mask[q - w] != 0 && labels[q - w] == 0) {
          labels[q - w] = nextLabel;
          stack[sp++] = q - w;
        }
        if (y < h - 1 && mask[q + w] != 0 && labels[q + w] == 0) {
          labels[q + w] = nextLabel;
          stack[sp++] = q + w;
        }
      }
      // rows were collected in flood-fill discovery order: sort by y
      // and merge duplicate rows into global min/max
      comp.rows.sort((a, b) => a.y.compareTo(b.y));
      final merged = <RowExtent>[];
      for (final r in comp.rows) {
        if (merged.isNotEmpty && merged.last.y == r.y) {
          final last = merged.last;
          if (r.min < last.min) last.min = r.min;
          if (r.max > last.max) last.max = r.max;
        } else {
          merged.add(r);
        }
      }
      comp.rows = merged;
      comps.add(comp);
      nextLabel++;
    }
  }
  return LabeledComponents(labels, comps);
}

// ------------------------------------------------------------ geometry

List<List<double>> _sortPts(List<List<double>> pts) {
  final list = List<List<double>>.from(pts);
  list.sort((a, b) {
    final c = a[0].compareTo(b[0]);
    if (c != 0) return c;
    return a[1].compareTo(b[1]);
  });
  return list;
}

double _cross(List<double> o, List<double> a, List<double> b) =>
    (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);

List<List<double>> convexHull(List<List<double>> pts) {
  if (pts.length < 3) return List<List<double>>.from(pts);
  final sorted = _sortPts(pts);
  final lower = <List<double>>[];
  final upper = <List<double>>[];
  for (final p in sorted) {
    while (lower.length >= 2 && _cross(lower[lower.length - 2], lower[lower.length - 1], p) <= 0) {
      lower.removeLast();
    }
    lower.add(p);
  }
  for (var i = sorted.length - 1; i >= 0; i--) {
    final p = sorted[i];
    while (upper.length >= 2 && _cross(upper[upper.length - 2], upper[upper.length - 1], p) <= 0) {
      upper.removeLast();
    }
    upper.add(p);
  }
  lower.removeLast();
  upper.removeLast();
  return lower + upper;
}

double polyPerimeter(List<List<double>> hull) {
  var per = 0.0;
  for (var i = 0; i < hull.length; i++) {
    final a = hull[i];
    final b = hull[(i + 1) % hull.length];
    final dx = b[0] - a[0];
    final dy = b[1] - a[1];
    per += math.sqrt(dx * dx + dy * dy);
  }
  return per;
}

double polyArea(List<List<double>> hull) {
  var s = 0.0;
  for (var i = 0; i < hull.length; i++) {
    final a = hull[i];
    final b = hull[(i + 1) % hull.length];
    s += a[0] * b[1] - b[0] * a[1];
  }
  return (s / 2).abs();
}

// outline polygon from row extents (fallback only)
List<List<double>> outlinePolygon(List<RowExtent> rows) {
  final pts = <List<double>>[];
  for (final r in rows) {
    pts.add([r.min.toDouble(), r.y.toDouble()]);
  }
  for (var i = rows.length - 1; i >= 0; i--) {
    final r = rows[i];
    pts.add([r.max.toDouble(), r.y.toDouble()]);
  }
  return pts;
}

// Moore-neighbourhood boundary tracing: ordered closed path of
// boundary pixels, capturing concave detail on all sides.
List<List<double>> traceBoundary(BubbleComp comp, Uint32List labels, int w, int h) {
  var sx = -1, sy = -1;
  outer:
  for (var y = comp.minY; y <= comp.maxY; y++) {
    for (var x = comp.minX; x <= comp.maxX; x++) {
      if (labels[y * w + x] == comp.id) {
        sx = x;
        sy = y;
        break outer;
      }
    }
  }
  if (sx < 0) return [];
  const dirs = [
    [1, 0], [1, 1], [0, 1], [-1, 1], [-1, 0], [-1, -1], [0, -1], [1, -1],
  ];
  bool at(int xx, int yy) {
    if (xx < 0 || yy < 0 || xx >= w || yy >= h) return false;
    return labels[yy * w + xx] == comp.id;
  }

  final path = <List<double>>[
    [sx.toDouble(), sy.toDouble()],
  ];
  var px = sx, py = sy;
  var bdir = 4; // start the scan looking W of the start pixel
  var guard = 0;
  final maxGuard = 8 * (comp.maxX - comp.minX + comp.maxY - comp.minY + 16) + 1000;
  while (guard++ < maxGuard) {
    var found = -1;
    for (var i = 0; i < 8; i++) {
      final d = (bdir + i) % 8;
      if (at(px + dirs[d][0], py + dirs[d][1])) {
        found = d;
        break;
      }
    }
    if (found < 0) break; // isolated single pixel
    final nx = px + dirs[found][0];
    final ny = py + dirs[found][1];
    if (nx == sx && ny == sy) break; // loop closed
    path.add([nx.toDouble(), ny.toDouble()]);
    bdir = (found + 6) % 8; // resume scanning from behind the move
    px = nx;
    py = ny;
  }
  return path;
}

// Radial prominence peaks: angular bins (5° each) around the centroid,
// max radius per bin, count local maxima standing out by >= 4.5% of
// the mean radius. Scale-invariant bump counter.
int radialPeaks(List<List<double>> outline, double cx, double cy) {
  const nb = 72;
  final bins = Float64List(nb);
  final seen = Uint8List(nb);
  var sumR = 0.0;
  for (final pt in outline) {
    final dx = pt[0] - cx;
    final dy = pt[1] - cy;
    final r = math.sqrt(dx * dx + dy * dy);
    sumR += r;
    var b = (((math.atan2(dy, dx) + math.pi) / (2 * math.pi)) * nb).floor() % nb;
    if (b < 0) b += nb;
    if (r > bins[b]) bins[b] = r;
    seen[b] = 1;
  }
  if (sumR <= 0) return 0;
  final meanR = sumR / outline.length;
  final filled = Float64List(nb);
  for (var i = 0; i < nb; i++) {
    if (seen[i] != 0) {
      filled[i] = bins[i];
      continue;
    }
    var best = -1.0;
    for (var d = 1; d < nb && best < 0; d++) {
      final l = (i - d + nb) % nb;
      final rr = (i + d) % nb;
      if (seen[l] != 0) {
        best = filled[l];
        break;
      }
      if (seen[rr] != 0) {
        best = filled[rr];
        break;
      }
    }
    filled[i] = best < 0 ? meanR : best;
  }
  final minProm = 0.045 * meanR;
  var peaks = 0;
  for (var i = 0; i < nb; i++) {
    final v = filled[i];
    var isMax = true;
    for (var k = -2; k <= 2; k++) {
      if (k == 0) continue;
      final nbi = filled[(i + k + nb) % nb];
      if (nbi > v || (nbi == v && k < 0)) {
        isMax = false;
        break;
      }
    }
    if (!isMax) continue;
    var leftMin = v, rightMin = v;
    for (var j = 1; j <= 6; j++) {
      final lv = filled[(i - j + nb) % nb];
      final rv = filled[(i + j) % nb];
      if (lv < leftMin) leftMin = lv;
      if (rv < rightMin) rightMin = rv;
    }
    if (v - leftMin >= minProm && v - rightMin >= minProm) peaks++;
  }
  return peaks;
}

class TurnStats {
  final int sharp;
  final int events;
  final int changes;
  final double frac;
  TurnStats(this.sharp, this.events, this.changes, this.frac);
}

// Turn statistics on a chord-resampled outline: sharp turns (shout
// spikes) and curvature sign-change runs (cloud scallops).
TurnStats turnStats(List<List<double>> poly, double minSeg) {
  final n = poly.length;
  if (n < 8) return TurnStats(0, 0, 0, 0);
  final pts = <List<double>>[];
  var consumed = 0;
  var i = 0;
  while (consumed < n) {
    final cur = poly[i];
    var acc = 0.0;
    var prev = cur;
    var j = i;
    var steps = 0;
    while (steps < n - consumed) {
      j = (j + 1) % n;
      steps++;
      final p = poly[j];
      acc += (p[0] - prev[0]).abs() + (p[1] - prev[1]).abs();
      prev = p;
      if (acc >= minSeg) break;
    }
    pts.add(cur);
    consumed += steps;
    if (acc < minSeg) break;
    i = j;
  }
  if (pts.length < 6) return TurnStats(0, 0, 0, 0);
  final dirs = <List<double>>[];
  for (var k = 0; k < pts.length; k++) {
    final a = pts[k];
    final b = pts[(k + 1) % pts.length];
    dirs.add([b[0] - a[0], b[1] - a[1]]);
  }
  var sharp = 0, events = 0, changes = 0, turns = 0;
  var lastSharpSign = 0, runSign = 0, runLen = 0;
  for (var m = 0; m < dirs.length; m++) {
    final u = dirs[m];
    final v = dirs[(m + 1) % dirs.length];
    final nu = math.sqrt(u[0] * u[0] + u[1] * u[1]);
    final nv = math.sqrt(v[0] * v[0] + v[1] * v[1]);
    if (nu < 1e-6 || nv < 1e-6) continue;
    final dot = u[0] * v[0] + u[1] * v[1];
    var ang = math.acos(math.max(-1.0, math.min(1.0, dot / (nu * nv))));
    final cross = u[0] * v[1] - u[1] * v[0];
    turns++;
    if (ang > 0.45) {
      sharp++;
      final es = cross > 0 ? 1 : -1;
      if (es != lastSharpSign) {
        events++;
        lastSharpSign = es;
      }
    }
    if (ang > 0.12 && ang <= 0.45) {
      final s = cross > 0 ? 1 : -1;
      if (s == runSign) {
        runLen++;
      } else {
        if (runSign != 0 && runLen >= 2) changes++;
        runSign = s;
        runLen = 1;
      }
    }
  }
  if (runSign != 0 && runLen >= 2) changes++; // closing run
  return TurnStats(sharp, events, changes, turns > 4 ? sharp / turns : 0.0);
}

// Chord-smoothed perimeter: removes pixel-trace staircasing bias.
double smoothPerimeter(List<List<double>> path, double minSeg) {
  final n = path.length;
  if (n < 4) return polyPerimeter(path);
  var per = 0.0;
  var consumed = 0;
  var i = 0;
  var px = path[0][0], py = path[0][1];
  while (consumed < n) {
    var acc = 0.0;
    var prevX = px, prevY = py;
    var j = i;
    var steps = 0;
    while (steps < n - consumed) {
      j = (j + 1) % n;
      steps++;
      acc += (path[j][0] - prevX).abs() + (path[j][1] - prevY).abs();
      prevX = path[j][0];
      prevY = path[j][1];
      if (acc >= minSeg) break;
    }
    per += math.sqrt((prevX - px) * (prevX - px) + (prevY - py) * (prevY - py));
    consumed += steps;
    if (acc < minSeg) break;
    px = prevX;
    py = prevY;
    i = j;
  }
  return per;
}

// ------------------------------------------------------------ features

Features features(BubbleComp comp, Uint32List labels, int w, int h) {
  final a = comp.area;
  final cx = comp.sumX / a, cy = comp.sumY / a;
  final mu20 = comp.sumX2 / a - cx * cx;
  final mu02 = comp.sumY2 / a - cy * cy;
  final mu11 = comp.sumXY / a - cx * cy;
  final common = math.sqrt(math.max(0.0, (mu20 - mu02) * (mu20 - mu02) + 4 * mu11 * mu11));
  var l1 = (mu20 + mu02 + common) / 2;
  var l2 = (mu20 + mu02 - common) / 2;
  if (l1 < 1e-6) l1 = 1e-6;
  if (l2 < 1e-6) l2 = 1e-6;
  final axisA = 2 * math.sqrt(l1); // semi-major
  final axisB = 2 * math.sqrt(l2); // semi-minor
  final theta = 0.5 * math.atan2(2 * mu11, mu20 - mu02);
  final cosT = math.cos(theta), sinT = math.sin(theta);

  final bw = (comp.maxX - comp.minX + 1).toDouble();
  final bh = (comp.maxY - comp.minY + 1).toDouble();
  var inter = 0, union = 0, outside = 0;
  var ox = 0.0, oy = 0.0, oxx = 0.0, oyy = 0.0;
  for (var y = comp.minY; y <= comp.maxY; y++) {
    for (var x = comp.minX; x <= comp.maxX; x++) {
      final p = y * w + x;
      final u = (x - cx) * cosT + (y - cy) * sinT;
      final v = -(x - cx) * sinT + (y - cy) * cosT;
      final e = (u * u) / (axisA * axisA) + (v * v) / (axisB * axisB);
      final inEll = e <= 1.08; // tolerance for anti-aliased edges
      final inComp = labels[p] == comp.id;
      if (inEll || inComp) union++;
      if (inEll && inComp) inter++;
      if (inComp && e > 1.25) {
        // well outside the ellipse → tail / spike candidate
        outside++;
        ox += x;
        oy += y;
        oxx += x * x;
        oyy += y * y;
      }
    }
  }
  final ellipseIoU = union > 0 ? inter / union : 0.0;

  // outside-pixel directional clustering (tail evidence)
  var tailScore = 0.0;
  if (outside > a * 0.005 && outside < a * 0.35) {
    final mox = ox / outside, moy = oy / outside;
    final dx = mox - cx, dy = moy - cy;
    final mDist = math.sqrt(dx * dx + dy * dy);
    final spread = math.sqrt(math.max(0.0, oxx / outside - mox * mox) +
        math.max(0.0, oyy / outside - moy * moy));
    if (mDist > axisB * 0.25 && spread < mDist * 1.9) {
      tailScore = math.min(1.0, mDist / (axisB + 1));
    }
  }

  // row width stats (rectangularity)
  var sumW = 0.0;
  final nRows = comp.rows.length;
  for (final r in comp.rows) {
    sumW += r.max - r.min + 1;
  }
  final meanW = sumW / nRows;
  var sumW2 = 0.0;
  for (final r in comp.rows) {
    final dw = r.max - r.min + 1 - meanW;
    sumW2 += dw * dw;
  }
  final widthVar = meanW > 0 ? math.sqrt(sumW2 / nRows) / meanW : 1.0;
  final fillRatio = a / (bw * bh);

  // outline / hull metrics (true traced boundary)
  var outline = traceBoundary(comp, labels, w, h);
  if (outline.length < 8) outline = outlinePolygon(comp.rows);
  final perim = smoothPerimeter(outline, 3);
  final hull = convexHull(outline);
  final hullPer = polyPerimeter(hull);
  final hullAr = polyArea(hull);
  final roughness = hullPer > 0 ? perim / hullPer : 1.0; // concavity
  final hullRatio = a > 0 ? hullAr / a : 1.0; // spikiness
  final ts = turnStats(outline, 10);
  final peaks = radialPeaks(outline, cx, cy);

  return Features(
    cx: cx,
    cy: cy,
    bw: bw,
    bh: bh,
    axisA: axisA,
    axisB: axisB,
    theta: theta,
    ellipseIoU: ellipseIoU.toDouble(),
    fillRatio: fillRatio,
    widthVar: widthVar,
    perim: perim,
    hullPer: hullPer,
    hullAr: hullAr,
    roughness: roughness,
    hullRatio: hullRatio,
    sharpCount: ts.sharp,
    spikeEvents: ts.events,
    scallops: ts.changes,
    sharpFrac: ts.frac,
    peaks: peaks,
    tailScore: tailScore,
    outline: outline,
  );
}

// Fraction of outline boundary with an ink stroke just outside it,
// probed along the LOCAL outline normal.
double borderInkCoverage(BubbleComp comp, Features f, Uint32List labels, int w, int h,
    PixelImage img, bool darkMode, int inkThreshold) {
  final outline = f.outline;
  final step = math.max(1, outline.length ~/ 400);
  var hitCount = 0, tot = 0;
  final d = img.data;
  double lum(int p) => 0.299 * d[p * 4] + 0.587 * d[p * 4 + 1] + 0.114 * d[p * 4 + 2];
  for (var i = step; i < outline.length - step; i += step) {
    final pt = outline[i];
    final pa = outline[i - step];
    final pb = outline[i + step];
    var tx = pb[0] - pa[0], ty = pb[1] - pa[1];
    final tl = math.sqrt(tx * tx + ty * ty);
    if (tl == 0) continue;
    tx /= tl;
    ty /= tl;
    var nx = -ty, ny = tx;
    if (nx * (pt[0] - f.cx) + ny * (pt[1] - f.cy) < 0) {
      nx = -nx;
      ny = -ny;
    }
    tot++;
    var hit = false;
    for (var r = 2; r <= 7 && !hit; r += 2) {
      for (var s = -1; s <= 1 && !hit; s++) {
        final x = (pt[0] + nx * r + tx * s).round();
        final y = (pt[1] + ny * r + ty * s).round();
        if (x < 0 || y < 0 || x >= w || y >= h) continue;
        final q = y * w + x;
        if (labels[q] == comp.id) continue; // still inside the fill
        if (darkMode) {
          if (lum(q) > 175) hit = true;
        } else {
          if (lum(q) < inkThreshold) hit = true;
        }
      }
    }
    if (hit) hitCount++;
  }
  return tot > 0 ? hitCount / tot : 0.0;
}

// classic ray-casting point-in-polygon
bool pointInPoly(double x, double y, List<List<double>> poly) {
  var inside = false;
  var j = poly.length - 1;
  for (var i = 0; i < poly.length; j = i++) {
    final xi = poly[i][0], yi = poly[i][1];
    final xj = poly[j][0], yj = poly[j][1];
    if (((yi > y) != (yj > y)) && (x < (xj - xi) * (y - yi) / (yj - yi) + xi)) {
      inside = !inside;
    }
  }
  return inside;
}

// ------------------------------------------------------------ classify

class Classification {
  final String type;
  final double confidence;
  Classification(this.type, this.confidence);
}

Classification classify(Features f, double cov, {int dots = 0, bool dark = false}) {
  // Rectangularity: near-constant row width + solid fill cleanly
  // separates boxes from bubbles.
  final rectLike = f.widthVar < 0.07 && f.fillRatio > 0.68 && f.hullRatio < 1.15;
  String type;
  double confidence;

  if (dark && rectLike) {
    // dark rectangular card → phone / system panel
    type = 'SYSTEM';
    confidence = math.min(0.95, 0.5 + f.fillRatio * 0.45);
  } else if (!dark && rectLike && f.hullRatio < 1.10) {
    // white rectangular caption box []
    type = 'NARRATION';
    confidence = math.min(0.95, 0.4 + f.fillRatio * 0.5);
  } else if ((f.spikeEvents >= 8 && f.hullRatio > 1.22) ||
      (f.sharpCount >= 12 && f.hullRatio > 1.1)) {
    // burst of sharp turns: spiky scream bubble ::
    type = 'SHOUT';
    confidence = math.max(0.3, math.min(0.99, f.spikeEvents / 18));
  } else if ((f.peaks >= 6 && f.scallops >= 3 && f.roughness > 1.02) ||
      (dots >= 2 && f.roughness > 1.07)) {
    // 6+ radial bumps + scallop runs + non-convex outline, or trail
    // dots → thought cloud ()
    type = 'THOUGHT';
    confidence = math.max(0.3, math.min(0.99, 0.3 + f.peaks * 0.06 + (dots > 0 ? 0.1 : 0)));
  } else {
    // Everything else with an inked border is a speech bubble “”.
    type = 'SPEECH';
    confidence = math.max(
        0.35,
        math.min(0.99, (math.max(f.ellipseIoU, 0.6) - 0.55) / 0.4 +
            (f.tailScore > 0.25 ? 0.15 : 0)));
  }
  return Classification(type, confidence);
}

// ----------------------------------------------------------- entry point

class _Keep {
  final BubbleComp comp;
  final Features f;
  final double cov;
  final bool dark;
  _Keep(this.comp, this.f, this.cov, this.dark);
}

DetectionResult detectBubbles(PixelImage img, DetectOptions o) {
  final w = img.width, h = img.height, total = w * h;
  final passes = [
    ('white', o.fillThreshold, o.chromaMax, false),
    if (o.detectDark) ('dark', o.darkThreshold, 55, true),
  ];

  final keeps = <_Keep>[];
  final dotCands = <Features>[];
  Uint32List? bestLabels;

  for (final pass in passes) {
    final mode = pass.$1;
    final t = pass.$2;
    final chroma = pass.$3;
    final isDark = pass.$4;
    var mask = buildMask(img, mode, t, chroma);
    mask = opening(mask, w, h, o.opening);
    final lc = labelComponents(mask, w, h);
    if (!isDark) bestLabels = lc.labels;

    for (final comp in lc.comps) {
      if (comp.area < o.minArea || comp.area > o.maxAreaRatio * total) continue;
      final bw = comp.maxX - comp.minX + 1;
      final bh = comp.maxY - comp.minY + 1;
      final aspect = bw / bh;
      if (aspect < 0.12 || aspect > 9) continue;
      // gutter / page background: spanning opposite edges or 3+ edges
      final touchL = comp.minX <= 1, touchR = comp.maxX >= w - 2;
      final touchT = comp.minY <= 1, touchB = comp.maxY >= h - 2;
      final touches = (touchL ? 1 : 0) + (touchR ? 1 : 0) + (touchT ? 1 : 0) + (touchB ? 1 : 0);
      if ((touchL && touchR) || (touchT && touchB) || touches >= 3) continue;

      final f = features(comp, lc.labels, w, h);
      if (isDark) {
        // dark pass: black speech bubbles AND dark rect panels
        if (f.ellipseIoU < 0.68 || f.fillRatio < 0.35) continue;
        final covD = borderInkCoverage(comp, f, lc.labels, w, h, img, true, o.inkThreshold);
        keeps.add(_Keep(comp, f, covD, true));
      } else {
        // solid containers only; spiky shout bursts override the gate
        final shouty = (f.spikeEvents >= 8 && f.hullRatio > 1.2) ||
            (f.sharpCount >= 12 && f.hullRatio > 1.1);
        if (f.fillRatio < 0.55 && !shouty) continue;
        final cov0 = borderInkCoverage(comp, f, lc.labels, w, h, img, false, o.inkThreshold);
        if (o.requireInkBorder && cov0 < o.minBorderFrac) continue;
        keeps.add(_Keep(comp, f, cov0, false));
      }
    }

    // thought-trail dot candidates (white pass only): small circles
    if (!isDark) {
      for (final comp in lc.comps) {
        if (comp.area < 24 || comp.area > 2600) continue;
        final df = features(comp, lc.labels, w, h);
        if (df.ellipseIoU > 0.80 && df.axisA / df.axisB < 1.5) dotCands.add(df);
      }
    }
  }

  // Filter dot candidates: impostors sit inside a kept bubble.
  final validDots = dotCands.where((df) {
    for (final k in keeps) {
      if (k.dark) {
        if (df.cx > k.comp.minX && df.cx < k.comp.maxX && df.cy > k.comp.minY && df.cy < k.comp.maxY) {
          return false;
        }
      } else if (pointInPoly(df.cx, df.cy, k.f.outline)) {
        return false;
      }
    }
    return true;
  }).toList();

  // Attribute each valid dot to its NEAREST cloud-shaped candidate.
  final dotCounts = List<int>.filled(keeps.length, 0);
  for (final dot in validDots) {
    var bestIdx = -1;
    var bestDist = double.infinity;
    for (var ki = 0; ki < keeps.length; ki++) {
      final k = keeps[ki];
      if (k.dark || k.f.roughness <= 1.03) continue;
      final ddx = dot.cx - k.f.cx, ddy = dot.cy - k.f.cy;
      final dist = math.sqrt(ddx * ddx + ddy * ddy);
      if (dist < bestDist) {
        bestDist = dist;
        bestIdx = ki;
      }
    }
    if (bestIdx < 0) continue;
    final k = keeps[bestIdx];
    final diag2 = math.sqrt(k.f.bw * k.f.bw + k.f.bh * k.f.bh);
    if (bestDist < diag2 * 0.75 + 90) dotCounts[bestIdx]++;
  }

  final allBubbles = <DetectedBubble>[];
  for (var ki = 0; ki < keeps.length; ki++) {
    final k = keeps[ki];
    final d = dotCounts[ki];
    final cls = classify(k.f, k.cov, dots: d, dark: k.dark);
    final poly = k.f.outline;
    final mstep = math.max(1, poly.length ~/ 240);
    final npoly = <List<double>>[];
    for (var j = 0; j < poly.length; j += mstep) {
      npoly.add([poly[j][0] / w, poly[j][1] / h]);
    }
    allBubbles.add(DetectedBubble(
      x: k.comp.minX / w,
      y: k.comp.minY / h,
      w: k.f.bw / w,
      h: k.f.bh / h,
      cx: k.f.cx / w,
      cy: k.f.cy / h,
      polygon: npoly,
      type: cls.type,
      confidence: cls.confidence,
      coverage: k.cov,
      dark: k.dark,
      labelId: k.comp.id,
    ));
  }

  // prune dark bubbles that mostly overlap a white bubble (that is
  // artwork inside a white bubble, not a black bubble)
  final whites = allBubbles.where((b) => !b.dark).toList();
  final darks = allBubbles.where((b) => b.dark).toList();
  final prunedDarks = darks.where((db) {
    for (final wb in whites) {
      final ix = math.max(0.0, math.min(db.x + db.w, wb.x + wb.w) - math.max(db.x, wb.x));
      final iy = math.max(0.0, math.min(db.y + db.h, wb.y + wb.h) - math.max(db.y, wb.y));
      final inter = (ix * iy) / (db.w * db.h);
      if (inter > 0.55) return false;
    }
    return true;
  }).toList();

  final finalBubbles = whites + prunedDarks;
  finalBubbles.sort((a, b) => a.cy.compareTo(b.cy));

  // Connector (//) candidates: a bubble that overlaps — or shares an
  // ink edge with — the bubble ABOVE it.
  for (var bi = 0; bi < finalBubbles.length; bi++) {
    final lo = finalBubbles[bi];
    for (var bj = 0; bj < bi; bj++) {
      final up = finalBubbles[bj];
      final ix = math.max(0.0, math.min(lo.x + lo.w, up.x + up.w) - math.max(lo.x, up.x));
      final iy = math.max(0.0, math.min(lo.y + lo.h, up.y + up.h) - math.max(lo.y, up.y));
      final interA = (ix * iy) / math.min(lo.w * lo.h, up.w * up.h);
      final vSep = lo.cy - up.cy;
      final minH = math.min(lo.h, up.h);
      final gap = math.max(0.0, math.max(lo.y - (up.y + up.h), up.y - (lo.y + lo.h)));
      final ox = ix / math.min(lo.w, up.w);
      if (vSep > 0.12 * minH && (interA > 0.14 || (ox > 0.3 && gap < 0.08 * minH))) {
        lo.linkedTo = bj;
      }
    }
  }

  // label → bubble index map (white pass labels only)
  final labelToBubble = <int, int>{};
  for (var bi = 0; bi < finalBubbles.length; bi++) {
    if (!finalBubbles[bi].dark) labelToBubble[finalBubbles[bi].labelId] = bi;
  }

  return DetectionResult(w, h, finalBubbles, bestLabels, labelToBubble);
}

/// Which bubble (if any) contains a point, using the detection label
/// mask; px/py in detection-space pixels. Returns bubble index or -1.
int bubbleAt(DetectionResult det, double px, double py) {
  final labels = det.labels;
  if (labels == null) return -1;
  final x = px.round(), y = py.round();
  if (x < 0 || y < 0 || x >= det.width || y >= det.height) return -1;
  final id = labels[y * det.width + x];
  if (id != 0) {
    final bi = det.labelToBubble[id];
    if (bi != null) return bi;
  }
  // dark bubbles are not in the white label mask → bbox fallback
  for (var i = 0; i < det.bubbles.length; i++) {
    final b = det.bubbles[i];
    if (!b.dark) continue;
    if (px >= b.x * det.width &&
        px <= (b.x + b.w) * det.width &&
        py >= b.y * det.height &&
        py <= (b.y + b.h) * det.height) {
      return i;
    }
  }
  return -1;
}
