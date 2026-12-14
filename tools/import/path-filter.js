// 轮廓简化、接合、排序和去除重复边缘。
(function (scope) {
  'use strict';
  function simplify(points, tolerance) {
    if (points.length <= 2) return points;
    const keep = new Uint8Array(points.length),
      stack = [0, points.length - 1],
      epsilon = tolerance * tolerance;
    keep[0] = keep[points.length - 1] = 1;
    while (stack.length) {
      const end = stack.pop(),
        start = stack.pop(),
        a = points[start],
        b = points[end];
      const dx = b[0] - a[0],
        dy = b[1] - a[1],
        length = dx * dx + dy * dy;
      let farthest = -1,
        greatest = epsilon;
      for (let i = start + 1; i < end; i++) {
        const px = points[i][0] - a[0],
          py = points[i][1] - a[1];
        const t = length ? Math.max(0, Math.min(1, (px * dx + py * dy) / length)) : 0;
        const rx = px - t * dx,
          ry = py - t * dy,
          distance = rx * rx + ry * ry;
        if (distance > greatest) {
          greatest = distance;
          farthest = i;
        }
      }
      if (farthest >= 0) {
        keep[farthest] = 1;
        stack.push(start, farthest, farthest, end);
      }
    }
    return points.filter((_, i) => keep[i]);
  }
  // Picks the lines that are drawn, best first, while keeping any one neighbourhood from
  // taking the whole budget. Each candidate's score (path.score) is divided by how full
  // the tiles it runs through already are, measured in "lines crossing a tile", so a
  // field of speckle fills up after its best few lines and the budget moves on to the
  // quieter parts of the picture: the figure, its features and folds. Scores only fall
  // as tiles fill, so a candidate is re-scored when it reaches the top (lazy greedy).
  function selectCrowded(pool, cap, width, height, tile, crowd) {
    const side = Math.max(4, tile),
      tilesX = Math.ceil(width / side),
      tilesY = Math.ceil(height / side),
      density = new Float32Array(tilesX * tilesY),
      heap = [];
    function push(item) {
      let i = heap.length;
      heap.push(item);
      while (i) {
        const parent = (i - 1) >>> 1;
        if (heap[parent].score >= item.score) break;
        heap[i] = heap[parent];
        i = parent;
      }
      heap[i] = item;
    }
    function pop() {
      const item = heap[0],
        last = heap.pop();
      if (!heap.length) return item;
      let i = 0;
      while (i * 2 + 1 < heap.length) {
        let child = i * 2 + 1;
        if (child + 1 < heap.length && heap[child + 1].score > heap[child].score) child++;
        if (heap[child].score <= last.score) break;
        heap[i] = heap[child];
        i = child;
      }
      heap[i] = last;
      return item;
    }
    for (const path of pool) {
      // How much of the line lies in each tile, in tile sides.
      const share = new Map(),
        points = path.points;
      for (let i = 1; i < points.length; i++) {
        const a = points[i - 1],
          b = points[i],
          id =
            Math.min(tilesY - 1, Math.max(0, Math.floor((a[1] + b[1]) / 2 / side))) * tilesX +
            Math.min(tilesX - 1, Math.max(0, Math.floor((a[0] + b[0]) / 2 / side)));
        share.set(id, (share.get(id) || 0) + Math.hypot(b[0] - a[0], b[1] - a[1]) / side);
      }
      let total = 0;
      for (const value of share.values()) total += value;
      if (total > 0) push({ path, tiles: [...share], total, score: path.score });
    }
    const selected = [];
    while (selected.length < cap && heap.length) {
      const item = pop();
      let crowded = 0;
      for (const [id, amount] of item.tiles) crowded += density[id] * amount;
      const score = item.path.score / (1 + (crowd * crowded) / item.total);
      if (score < item.score - 1e-9) {
        item.score = score;
        push(item);
        continue;
      }
      selected.push(item.path);
      for (const [id, amount] of item.tiles) density[id] += amount;
    }
    // The most important lines keep the first places in the drawing order.
    return selected.sort((a, b) => b.score - a.score);
  }
  function selectPaths(raw, cap, width, height, spatialWeight) {
    if (!spatialWeight || raw.length <= cap) return raw.slice(0, cap);
    const tilesX = 12,
      tilesY = 8,
      density = new Float32Array(tilesX * tilesY),
      heap = [];
    function push(item) {
      let i = heap.length;
      heap.push(item);
      while (i) {
        const parent = (i - 1) >>> 1;
        if (heap[parent].score >= item.score) break;
        heap[i] = heap[parent];
        i = parent;
      }
      heap[i] = item;
    }
    function pop() {
      const item = heap[0],
        last = heap.pop();
      if (!heap.length) return item;
      let i = 0;
      while (i * 2 + 1 < heap.length) {
        let child = i * 2 + 1;
        if (child + 1 < heap.length && heap[child + 1].score > heap[child].score) child++;
        if (heap[child].score <= last.score) break;
        heap[i] = heap[child];
        i = child;
      }
      heap[i] = last;
      return item;
    }
    for (let id = 0; id < raw.length; id++) {
      const path = raw[id];
      let x = 0,
        y = 0;
      for (const point of path.points) {
        x += point[0];
        y += point[1];
      }
      x /= path.points.length;
      y /= path.points.length;
      const tile =
        Math.min(tilesY - 1, Math.max(0, Math.floor((y * tilesY) / height))) * tilesX +
        Math.min(tilesX - 1, Math.max(0, Math.floor((x * tilesX) / width)));
      const score = path.length * Math.sqrt(path.strength);
      push({ id, path, tile, base: score, score, stamp: 0 });
    }
    const selected = [];
    while (selected.length < cap && heap.length) {
      const item = pop();
      if (item.stamp !== density[item.tile]) {
        item.score = item.base / (1 + density[item.tile] * spatialWeight);
        item.stamp = density[item.tile];
        push(item);
        continue;
      }
      selected.push(item.path);
      density[item.tile]++;
    }
    // The largest structural contours retain their drawing order while spatial
    // coverage protects small flowers/embroidery from dense hair competition.
    return selected.sort((a, b) => b.length * Math.sqrt(b.strength) - a.length * Math.sqrt(a.strength));
  }
  function smoothPath(points, sigma) {
    if (sigma < 0.25 || points.length < 5) return points;
    const first = points[0],
      last = points[points.length - 1];
    const closed = Math.hypot(first[0] - last[0], first[1] - last[1]) < 1e-6;
    const ring = closed ? points.slice(0, -1) : points,
      n = ring.length,
      radius = Math.ceil(sigma * 2.5),
      kernel = [];
    for (let k = -radius; k <= radius; k++) kernel.push(Math.exp(-(k * k) / (2 * sigma * sigma)));
    const out = new Array(n);
    for (let i = 0; i < n; i++) {
      // Open strokes keep their ends and narrow the window symmetrically there,
      // so a line neither shortens nor bends toward its own interior.
      const r = closed ? Math.min(radius, Math.floor((n - 1) / 2)) : Math.min(radius, i, n - 1 - i);
      if (!r) {
        out[i] = ring[i];
        continue;
      }
      let sx = 0,
        sy = 0,
        sw = 0;
      for (let k = -r; k <= r; k++) {
        const p = ring[closed ? (i + k + n) % n : i + k],
          w = kernel[k + radius];
        sx += p[0] * w;
        sy += p[1] * w;
        sw += w;
      }
      out[i] = [sx / sw, sy / sw];
    }
    if (closed) out.push(out[0]);
    return out;
  }
  function stitchPaths(paths, maxGap, minFacing) {
    // Join open ends that continue each other across a small gap, so one edge
    // broken by the weak-edge threshold is drawn as one stroke.
    const limit = maxGap * maxGap,
      cell = Math.max(1, maxGap);
    const items = paths.map(path => ({ ...path, alive: true }));
    for (let pass = 0; pass < 3; pass++) {
      const grid = new Map(),
        ends = [];
      for (const path of items) {
        if (!path.alive) continue;
        const pts = path.points,
          first = pts[0],
          last = pts[pts.length - 1];
        if (Math.hypot(first[0] - last[0], first[1] - last[1]) < 0.01) continue;
        for (const end of [0, 1]) {
          const p = end ? last : first,
            step = end ? -1 : 1;
          let j = end ? pts.length - 1 : 0;
          while (j + step >= 0 && j + step < pts.length && Math.hypot(p[0] - pts[j][0], p[1] - pts[j][1]) < 3)
            j += step;
          const q = pts[j],
            dx = p[0] - q[0],
            dy = p[1] - q[1],
            length = Math.hypot(dx, dy);
          if (!length) continue;
          const item = { path, end, p, dx: dx / length, dy: dy / length };
          ends.push(item);
          const key = Math.floor(p[0] / cell) + ',' + Math.floor(p[1] / cell);
          let bucket = grid.get(key);
          if (!bucket) grid.set(key, (bucket = []));
          bucket.push(item);
        }
      }
      const pairs = [];
      for (const a of ends) {
        const ax = Math.floor(a.p[0] / cell),
          ay = Math.floor(a.p[1] / cell);
        for (let ox = -1; ox <= 1; ox++)
          for (let oy = -1; oy <= 1; oy++) {
            const bucket = grid.get(ax + ox + ',' + (ay + oy));
            if (!bucket) continue;
            for (const b of bucket) {
              if (b.path === a.path) continue;
              const dx = b.p[0] - a.p[0],
                dy = b.p[1] - a.p[1],
                d2 = dx * dx + dy * dy;
              if (d2 > limit) continue;
              const d = Math.sqrt(d2);
              // Touching ends only need to continue each other; separated ends
              // must also point across the gap toward one another.
              const facing =
                d < 0.5
                  ? (a.dx * -b.dx + a.dy * -b.dy) * 2
                  : (a.dx * dx) / d + (a.dy * dy) / d + ((b.dx * -dx) / d + (b.dy * -dy) / d);
              if (facing < minFacing * 2 - 1e-9 && !(d < 0.5 && facing > 0)) continue;
              pairs.push({ a, b, cost: d - facing });
            }
          }
      }
      pairs.sort((x, y) => x.cost - y.cost);
      const taken = new Set();
      let merged = 0;
      for (const { a, b } of pairs) {
        if (taken.has(a) || taken.has(b) || !a.path.alive || !b.path.alive || a.path === b.path) continue;
        taken.add(a);
        taken.add(b);
        let left = a.path.points,
          right = b.path.points;
        if (a.end === 0) left = left.slice().reverse();
        if (b.end === 1) right = right.slice().reverse();
        const total = a.path.length + b.path.length;
        a.path.strength = (a.path.strength * a.path.length + b.path.strength * b.path.length) / Math.max(1e-9, total);
        a.path.length =
          total + Math.hypot(left[left.length - 1][0] - right[0][0], left[left.length - 1][1] - right[0][1]);
        a.path.points = left.concat(right);
        b.path.alive = false;
        merged++;
        for (const item of ends) if (item.path === a.path) taken.add(item);
      }
      if (!merged) break;
    }
    return items.filter(path => path.alive).map(({ points, length, strength }) => ({ points, length, strength }));
  }
  function dropHalos(pool, width, height, radius, share, ratio) {
    // A weak line running beside a much stronger one is the shoulder of that
    // edge, not a separate feature. Stronger lines are accepted first.
    const best = new Float32Array(width * height),
      r = Math.max(1, Math.round(radius)),
      kept = [];
    for (const path of pool) {
      let near = 0,
        total = 0;
      for (const [x, y] of path.points) {
        const ix = Math.round(x),
          iy = Math.round(y);
        if (ix < 0 || iy < 0 || ix >= width || iy >= height) continue;
        total++;
        let strongest = 0;
        for (let dy = -r; dy <= r && strongest < path.strength * ratio; dy++) {
          const yy = iy + dy;
          if (yy < 0 || yy >= height) continue;
          for (let dx = -r; dx <= r; dx++) {
            const xx = ix + dx;
            if (xx < 0 || xx >= width) continue;
            const value = best[yy * width + xx];
            if (value > strongest) strongest = value;
          }
        }
        if (strongest >= path.strength * ratio) near++;
      }
      if (total && near / total >= share) continue;
      kept.push(path);
      for (const [x, y] of path.points) {
        const ix = Math.round(x),
          iy = Math.round(y);
        if (ix < 0 || iy < 0 || ix >= width || iy >= height) continue;
        const i = iy * width + ix;
        if (best[i] < path.strength) best[i] = path.strength;
      }
    }
    return kept;
  }

  const api = { simplify, selectCrowded, selectPaths, smoothPath, stitchPaths, dropHalos };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else scope.PathFilter = api;
})(globalThis);
