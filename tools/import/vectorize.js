// 增强线稿生成，后台线程与命令行共用同一算法。
(function (scope) {
  'use strict';
  const { simplify, selectCrowded, selectPaths, smoothPath, stitchPaths, dropHalos } =
    typeof module !== 'undefined' ? require('./path-filter.js') : scope.PathFilter;
  // overrides / report are for tests and tuning tools: option values to replace, and an
  // object that receives what each stage kept.
  function vectorize(rgba, width, height, overrides, report) {
    if (
      !Number.isInteger(width) ||
      !Number.isInteger(height) ||
      width < 3 ||
      height < 3 ||
      rgba.length < width * height * 4
    )
      return { contours: [], weights: [] };
    // Lengths are in output units (the 1536-wide contour space), so a larger
    // tracing image adds detail without admitting proportionally more speckle.
    const options = {
      highThreshold: 22,
      lowThreshold: 8,
      minLength: 7,
      simplify: 0.45,
      maxPaths: 4800,
      spatialSelection: 0.025,
      maxPoints: 110000,
      chroma: 1,
      stitch: 2,
      stitchFacing: 0.5,
      halo: 6,
      haloShare: 0.7,
      haloRatio: 2.2,
      smoothStrong: 0.4,
      smoothWeak: 2,
      smoothHigh: 40,
      smoothLow: 10,
      // What makes the line art look like the picture is which lines are drawn, not how
      // many. A picture's loudest edges are often its texture (speckled water, gravel,
      // foliage). Ranked by raw contrast alone, the 4000 lines of the first tracer went
      // mostly to such texture and the figure stayed nearly empty. So:
      //  - texture is told from structure (see the cells below) and lowers a line's score
      //    and pen (textureWeight); short lines must be longer where it is textured
      //    (busyLength, textureFree);
      //  - a line's score also falls with how much it winds (winding), and the selection
      //    spreads the budget over the picture (tile, crowd; selectCrowded);
      //  - faint lines are held to a higher standard, which keeps faces and skin clean:
      //    they must run longer (weakLength), must not be ragged (weakRough, roughBelow),
      //    and one that runs beside a much stronger line within `halo` is that edge's
      //    shadow, not a second line (the wider halo removes the doubled jaw and cheek
      //    lines of soft shading).
      // Adaptive thresholds can recover softer edges in quiet regions.
      // The default keeps them fixed so smooth faces pick up less noise.
      // Short curves still need to survive if they define eyes or mouths.
      // Use the surrounding texture to distinguish these isolated details
      // from repeated edges in foliage and other densely drawn regions.
      // busyLength, textureWeight and winding penalize cluttered lines.
      // weakLength and weakRough bound the cost of faint edges.
      // textureSpread controls the neighbourhood used for the texture cap.
      // To compare against the original selection, use halo 2 with crowd,
      // adapt, textureSpread, busyLength, weakLength and weakRough set to 0.
      busyCell: 12, // units: cells the local edge energy is averaged over
      adapt: 0, // 0 = global thresholds; 1 = thresholds proportional to local energy
      gainMin: 0.55,
      gainMax: 2,
      floor: 4, // raw gradient below which nothing is traced, whatever the gain
      minStrength: 5, // a line's mean raw gradient must reach this
      weakLength: 2.5, // extra minimum length for lines fainter than highThreshold
      busyLength: 0.5, // extra minimum length per unit of texture above textureFree
      textureFree: 0.45,
      textureWeight: 1, // how much texture lowers a line's score and pen
      winding: 0.8, // exponent of the tortuosity penalty in a line's score
      weightLength: 0.3, // how much a line's length lifts its pen
      weightGain: 0, // how much of the local gain counts for the pen (0 = raw contrast)
      weakWinding: 0, // faint lines that wind more than this are dropped (0 = keep)
      weakRough: 0.25, // lines fainter than roughBelow that turn more than this per unit are dropped (0 = keep)
      roughBelow: 30,
      textureSpread: 24, // smoothing rounds for the neighbourhood a cell's texture is capped by (0 = off)
      textureIsland: 1, // the cap, as a multiple of the neighbourhood's mean texture
      tile: 48, // units: side of the selection tiles
      crowd: 0.6, // how fast a line's score falls as its tiles fill up (0 = first tracer's selection)
      // Normalize local edge energy against a lower bound on the median.
      // The median can be nearly zero on a large, flat background, so even
      // a few short curves would dominate the surrounding texture estimate.
      // Without the floor the filter could discard isolated drawn features,
      // including small eyes and mouths, as dense texture.
      // When the median already exceeds the floor, normalization uses the
      // measured median unchanged.
      energyFloor: 8
    };
    if (overrides) Object.assign(options, overrides);
    const count = width * height,
      unit = 1536 / width;
    const gray = new Float32Array(count),
      temp = new Float32Array(count),
      blur = new Float32Array(count);
    const cb = new Float32Array(count),
      cr = new Float32Array(count);
    const mag = new Float32Array(count),
      thin = new Float32Array(count),
      edge = new Uint8Array(count);
    for (let i = 0; i < count; i++) {
      const r = rgba[i * 4],
        g = rgba[i * 4 + 1],
        b = rgba[i * 4 + 2];
      gray[i] = r * 0.299 + g * 0.587 + b * 0.114;
      cb[i] = -0.168736 * r - 0.331264 * g + 0.5 * b;
      cr[i] = 0.5 * r - 0.418688 * g - 0.081312 * b;
    }
    // Small binomial blur suppresses JPEG/texture noise without flattening the
    // distant flowers and thin embroidery. Every subsequent point comes from
    // a source edge, not a generated/hallucinated drawing.
    function smoothPlane(source, target) {
      for (let y = 0; y < height; y++)
        for (let x = 0; x < width; x++) {
          const i = y * width + x;
          temp[i] =
            (source[y * width + Math.max(0, x - 1)] + 2 * source[i] + source[y * width + Math.min(width - 1, x + 1)]) /
            4;
        }
      for (let y = 0; y < height; y++)
        for (let x = 0; x < width; x++) {
          const i = y * width + x;
          target[i] =
            (temp[Math.max(0, y - 1) * width + x] + 2 * temp[i] + temp[Math.min(height - 1, y + 1) * width + x]) / 4;
        }
    }
    smoothPlane(gray, blur);
    smoothPlane(cb, cb);
    smoothPlane(cr, cr);
    // Gradient of luminance and chroma together (Di Zenzo structure tensor), so
    // hue boundaries with little brightness change, such as pink thread on white
    // silk or a reddish shadow on skin, are traced too. On a pure brightness edge
    // it equals the plain Sobel magnitude, keeping the thresholds' meaning.
    const gx = gray,
      gy = temp;
    gx.fill(0);
    gy.fill(0);
    const planes = [blur, cb, cr],
      planeWeights = [1, options.chroma, options.chroma];
    for (let y = 1; y < height - 1; y++)
      for (let x = 1; x < width - 1; x++) {
        const i = y * width + x;
        let e = 0,
          f = 0,
          g = 0;
        for (let c = 0; c < 3; c++) {
          const p = planes[c],
            w = planeWeights[c];
          const sx =
            (-p[i - width - 1] + p[i - width + 1] - 2 * p[i - 1] + 2 * p[i + 1] - p[i + width - 1] + p[i + width + 1]) *
            w;
          const sy =
            (-p[i - width - 1] -
              2 * p[i - width] -
              p[i - width + 1] +
              p[i + width - 1] +
              2 * p[i + width] +
              p[i + width + 1]) *
            w;
          e += sx * sx;
          f += sx * sy;
          g += sy * sy;
        }
        const t = Math.sqrt((e - g) * (e - g) + 4 * f * f),
          m = Math.sqrt((e + g + t) / 2);
        let vx, vy;
        if (e >= g) {
          vx = e - g + t;
          vy = 2 * f;
        } else {
          vx = 2 * f;
          vy = g - e + t;
        }
        const length = Math.hypot(vx, vy);
        if (length > 0 && m > 0) {
          gx[i] = (m * vx) / length;
          gy[i] = (m * vy) / length;
          mag[i] = m;
        }
      }
    function sample(x, y) {
      const ix = Math.floor(x),
        iy = Math.floor(y),
        rx = x - ix,
        ry = y - iy,
        i = iy * width + ix;
      return (
        (mag[i] * (1 - rx) + mag[i + 1] * rx) * (1 - ry) + (mag[i + width] * (1 - rx) + mag[i + width + 1] * rx) * ry
      );
    }
    for (let y = 2; y < height - 2; y++)
      for (let x = 2; x < width - 2; x++) {
        const i = y * width + x,
          m = mag[i];
        if (m < 3) continue;
        const dx = gx[i] / m,
          dy = gy[i] / m,
          a = sample(x + dx, y + dy),
          b = sample(x - dx, y - dy);
        // Continuous nonmaximum suppression follows the actual edge normal,
        // avoiding four-direction stair steps and doubled corners.
        if (m >= a && m > b) thin[i] = m;
      }
    // Local edge energy: the mean gradient magnitude per cell, smoothed over the
    // neighbouring cells and expressed against the picture's median cell. From it a
    // gain per cell: above 1 where the picture is quiet, below 1 where it is busy.
    // Texture is told from structure by order: around a contour, a fold or a lock of
    // hair the gradients share a direction; in speckle they point everywhere. The
    // structure tensor summed per cell gives that coherence (0 disorder .. 1 one
    // direction), and texture = energy x (1 - coherence): high only where there are
    // many edges and they are disordered.
    const cell = Math.max(4, Math.round(options.busyCell / unit)),
      gridW = Math.ceil(width / cell),
      gridH = Math.ceil(height / cell),
      energy = new Float32Array(gridW * gridH),
      texture = new Float32Array(gridW * gridH),
      gain = new Float32Array(gridW * gridH).fill(1);
    {
      const cells = gridW * gridH,
        members = new Uint32Array(cells),
        jxx = new Float32Array(cells),
        jyy = new Float32Array(cells),
        jxy = new Float32Array(cells);
      for (let y = 0; y < height; y++) {
        const row = Math.floor(y / cell) * gridW;
        for (let x = 0; x < width; x++) {
          const g = row + Math.floor(x / cell),
            i = y * width + x;
          members[g]++;
          if (!mag[i]) continue;
          energy[g] += mag[i];
          jxx[g] += gx[i] * gx[i];
          jyy[g] += gy[i] * gy[i];
          jxy[g] += gx[i] * gy[i];
        }
      }
      for (let g = 0; g < cells; g++) energy[g] /= members[g] || 1;
      const pass = new Float32Array(cells);
      function spread(plane, rounds) {
        for (let round = 0; round < rounds; round++) {
          for (let y = 0; y < gridH; y++)
            for (let x = 0; x < gridW; x++) {
              let sum = 0,
                weight = 0;
              for (let dy = -1; dy <= 1; dy++)
                for (let dx = -1; dx <= 1; dx++) {
                  const xx = x + dx,
                    yy = y + dy;
                  if (xx < 0 || yy < 0 || xx >= gridW || yy >= gridH) continue;
                  const w = (dx ? 1 : 2) * (dy ? 1 : 2);
                  sum += plane[yy * gridW + xx] * w;
                  weight += w;
                }
              pass[y * gridW + x] = sum / weight;
            }
          plane.set(pass);
        }
      }
      spread(energy, 2);
      spread(jxx, 1);
      spread(jyy, 1);
      spread(jxy, 1);
      const sorted = Float32Array.from(energy).sort(),
        median = Math.max(sorted[sorted.length >> 1] || 1, options.energyFloor || 0);
      for (let g = 0; g < cells; g++) {
        energy[g] /= median;
        const sum = jxx[g] + jyy[g],
          coherence = sum > 0 ? Math.sqrt((jxx[g] - jyy[g]) * (jxx[g] - jyy[g]) + 4 * jxy[g] * jxy[g]) / sum : 1;
        texture[g] = energy[g] * (1 - coherence);
        if (options.adapt > 0)
          gain[g] = Math.min(
            options.gainMax,
            Math.max(options.gainMin, Math.pow(Math.max(energy[g], 0.02), -options.adapt))
          );
      }
      // An isolated cluster of short edges can describe a facial feature.
      // A single cell may look as busy as foliage even if its surroundings
      // are smooth. Cap local texture by the average of a wider region to
      // keep these small features. Repeated texture in a dense region will
      // still have a high neighbourhood average.
      if (options.textureSpread > 0) {
        const wide = Float32Array.from(texture);
        spread(wide, options.textureSpread);
        for (let g = 0; g < cells; g++) texture[g] = Math.min(texture[g], wide[g] * options.textureIsland);
      }
    }
    // Bilinear between cell centres, so the thresholds have no visible cell borders.
    function gainAt(x, y) {
      const fx = Math.min(gridW - 1, Math.max(0, (x + 0.5) / cell - 0.5)),
        fy = Math.min(gridH - 1, Math.max(0, (y + 0.5) / cell - 0.5)),
        x0 = Math.floor(fx),
        y0 = Math.floor(fy),
        x1 = Math.min(gridW - 1, x0 + 1),
        y1 = Math.min(gridH - 1, y0 + 1),
        rx = fx - x0,
        ry = fy - y0;
      return (
        (gain[y0 * gridW + x0] * (1 - rx) + gain[y0 * gridW + x1] * rx) * (1 - ry) +
        (gain[y1 * gridW + x0] * (1 - rx) + gain[y1 * gridW + x1] * rx) * ry
      );
    }
    if (options.adapt > 0)
      for (let y = 2; y < height - 2; y++)
        for (let x = 2; x < width - 2; x++) {
          const i = y * width + x;
          if (thin[i]) thin[i] = thin[i] < options.floor ? 0 : thin[i] * gainAt(x, y);
        }
    const high = options.highThreshold,
      low = options.lowThreshold,
      queue = new Int32Array(count);
    let head = 0,
      tail = 0;
    for (let i = 0; i < count; i++)
      if (thin[i] >= high) {
        edge[i] = 1;
        queue[tail++] = i;
      }
    const offsets = [-width - 1, -width, -width + 1, 1, width + 1, width, width - 1, -1],
      opposite = [4, 5, 6, 7, 0, 1, 2, 3];
    // Weak detail must connect to a genuine strong edge; isolated low-contrast
    // noise is excluded instead of drawing everything with a low threshold.
    while (head < tail) {
      const current = queue[head++];
      for (const d of offsets) {
        const n = current + d;
        if (!edge[n] && thin[n] >= low) {
          edge[n] = 1;
          queue[tail++] = n;
        }
      }
    }
    const adjacency = new Uint8Array(count),
      used = new Uint8Array(count),
      degree = new Uint8Array(count);
    for (let y = 2; y < height - 2; y++)
      for (let x = 2; x < width - 2; x++) {
        const i = y * width + x;
        if (!edge[i]) continue;
        for (let direction = 0; direction < 8; direction++) {
          const n = i + offsets[direction];
          if (!edge[n]) continue;
          // Suppress triangular links where a diagonal already has an orthogonal
          // bridge. True diagonal strokes keep their diagonal connection.
          if (!(direction & 1)) {
            const nx = n % width,
              ny = Math.floor(n / width);
            if (edge[y * width + nx] || edge[ny * width + x]) continue;
          }
          adjacency[i] |= 1 << direction;
          degree[i]++;
        }
      }
    function position(i) {
      const x = i % width,
        y = Math.floor(i / width),
        m = mag[i],
        dx = gx[i] / m,
        dy = gy[i] / m;
      const a = sample(x - dx, y - dy),
        b = sample(x + dx, y + dy),
        divisor = a - 2 * m + b;
      const shift = divisor ? Math.max(-0.5, Math.min(0.5, (a - b) / (2 * divisor))) : 0;
      return [x + shift * dx, y + shift * dy];
    }
    const raw = [],
      minLength = options.minLength / unit;
    function walk(start) {
      let current = start,
        previous = -1,
        length = 0,
        strength = 0,
        steps = 0;
      const points = [position(start)];
      while (true) {
        const available = adjacency[current] & ~used[current];
        if (!available) break;
        let best = -1,
          bestScore = -Infinity;
        for (let d = 0; d < 8; d++)
          if (available & (1 << d)) {
            const next = current + offsets[d],
              dx = (next % width) - (current % width),
              dy = Math.floor(next / width) - Math.floor(current / width);
            const directionScore =
              previous < 0
                ? 0
                : (dx * ((current % width) - (previous % width)) +
                    dy * (Math.floor(current / width) - Math.floor(previous / width))) /
                  Math.hypot(dx, dy);
            const score = directionScore * 200 + Math.min(160, mag[next]);
            if (score > bestScore) {
              bestScore = score;
              best = d;
            }
          }
        if (best < 0) break;
        const next = current + offsets[best];
        used[current] |= 1 << best;
        used[next] |= 1 << opposite[best];
        length += best & 1 ? 1 : Math.SQRT2;
        strength += mag[current];
        steps++;
        points.push(position(next));
        previous = current;
        current = next;
        if (current === start) break;
      }
      if (length >= minLength && points.length >= 3)
        raw.push({ points, length, strength: strength / Math.max(1, steps) });
    }
    // Endpoints lead to continuous outlines; edge-use bits preserve all branches
    // through intersections instead of throwing away already-visited pixels.
    for (let i = 0; i < count; i++) if (degree[i] === 1 && !used[i]) walk(i);
    for (let i = 0; i < count; i++) while (adjacency[i] & ~used[i]) walk(i);
    // An edge's position error grows as its contrast falls. Weak lines are
    // averaged along their length so noise does not read as a jagged stroke.
    for (const path of raw) {
      const t = Math.min(
        1,
        Math.max(0, (options.smoothHigh - path.strength) / (options.smoothHigh - options.smoothLow))
      );
      path.points = smoothPath(
        path.points,
        (options.smoothStrong + (options.smoothWeak - options.smoothStrong) * t) / unit
      );
    }
    let pool = stitchPaths(raw, options.stitch / unit, options.stitchFacing);
    const stitched = pool.length;
    // What each line is worth: its contrast against its own surroundings (local), its
    // length, and how straight it runs. A strand of hair or a contour covers ground;
    // a speckle of the same length turns in on itself (winding = length / extent).
    for (const path of pool) {
      let g = 0,
        e = 0,
        t = 0,
        minX = Infinity,
        minY = Infinity,
        maxX = -Infinity,
        maxY = -Infinity;
      for (const [x, y] of path.points) {
        const c =
          Math.min(gridH - 1, Math.max(0, Math.floor(y / cell))) * gridW +
          Math.min(gridW - 1, Math.max(0, Math.floor(x / cell)));
        g += gain[c];
        e += energy[c];
        t += texture[c];
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
      }
      path.busy = e / path.points.length;
      path.gain = g / path.points.length;
      path.texture = t / path.points.length;
      path.local = (path.strength * g) / path.points.length;
      path.winding = Math.max(1, path.length / Math.max(1, Math.hypot(maxX - minX, maxY - minY)));
      // Raggedness: how much the line turns per unit of length, read on chords a few
      // pixels long. A drawn contour runs smooth; an edge of soft shading jitters.
      let turned = 0,
        heading = null;
      const stride = Math.max(2, Math.round(2 / unit));
      for (let i = stride; i < path.points.length; i += stride) {
        const a = path.points[i - stride],
          b = path.points[i],
          angle = Math.atan2(b[1] - a[1], b[0] - a[0]);
        if (heading !== null) {
          let delta = Math.abs(angle - heading);
          if (delta > Math.PI) delta = 2 * Math.PI - delta;
          turned += delta;
        }
        heading = angle;
      }
      path.rough = turned / Math.max(1, path.length * unit);
      path.score =
        (path.length * Math.sqrt(path.local)) /
        Math.pow(path.winding, options.winding) /
        (1 + options.textureWeight * path.texture);
    }
    if (options.adapt > 0 || options.busyLength > 0)
      pool = pool.filter(
        path =>
          path.strength >= options.minStrength &&
          !(options.weakWinding > 0 && path.strength < options.highThreshold && path.winding > options.weakWinding) &&
          !(options.weakRough > 0 && path.strength < options.roughBelow && path.rough > options.weakRough) &&
          path.length >=
            minLength *
              (1 + options.busyLength * Math.max(0, path.texture - options.textureFree)) *
              // A faint line has to run further to count: the lowered thresholds of quiet
              // regions also admit ragged bits of shading, which are short.
              (1 + options.weakLength * Math.max(0, 1 - path.strength / options.highThreshold))
      );
    pool.sort((a, b) => b.length * Math.sqrt(b.strength) - a.length * Math.sqrt(a.strength));
    pool = dropHalos(pool, width, height, options.halo / unit, options.haloShare, options.haloRatio);
    const selected =
        options.crowd > 0
          ? selectCrowded(pool, options.maxPaths, width, height, options.tile / unit, options.crowd)
          : selectPaths(pool, options.maxPaths, width, height, options.spatialSelection),
      maxPoints = options.maxPoints;
    if (report)
      Object.assign(report, {
        raw: raw.length,
        stitched,
        pool: pool.length,
        poolLength: pool.reduce((sum, path) => sum + path.length, 0) * unit,
        selected: selected.length,
        // Share of the drawn length that lies where the picture is busiest (energy above
        // twice its median) and where it is quiet (below half).
        busyShare:
          selected.reduce((sum, path) => sum + (path.busy > 2 ? path.length : 0), 0) /
          Math.max(
            1,
            selected.reduce((sum, path) => sum + path.length, 0)
          ),
        rough: (() => {
          const values = selected.map(path => path.rough).sort((a, b) => a - b);
          return [0.25, 0.5, 0.75, 0.9].map(q => Math.round(values[Math.floor(q * (values.length - 1))] * 1000) / 1000);
        })(),
        quietShare:
          selected.reduce((sum, path) => sum + (path.busy < 0.5 ? path.length : 0), 0) /
          Math.max(
            1,
            selected.reduce((sum, path) => sum + path.length, 0)
          )
      });
    let epsilon = options.simplify / unit,
      simplified;
    for (let attempt = 0; attempt < 8; attempt++) {
      simplified = selected.map(path => simplify(path.points, epsilon));
      if (simplified.reduce((sum, points) => sum + points.length, 0) <= maxPoints) break;
      epsilon *= 1.35;
    }
    // Weight is a line's rank within this image: strong silhouettes draw bold, texture
    // draws light, whatever the image's overall contrast. The rank is by contrast
    // against the line's own surroundings, lifted a little by length, so the soft
    // outline of a face is not drawn thinner than a hard speck in the background.
    const importance = path =>
      options.crowd > 0 || options.adapt > 0
        ? (Math.sqrt(path.strength * Math.pow(path.gain, options.weightGain)) *
            Math.pow(Math.max(1, path.length * unit), options.weightLength)) /
          path.winding /
          (1 + options.textureWeight * path.texture)
        : path.strength;
    const strengths = selected.map(importance).sort((a, b) => a - b);
    function rank(value) {
      let lo = 0,
        hi = strengths.length;
      while (lo < hi) {
        const middle = (lo + hi) >>> 1;
        if (strengths[middle] < value) lo = middle + 1;
        else hi = middle;
      }
      return strengths.length > 1 ? lo / (strengths.length - 1) : 1;
    }
    let kept = 0;
    const contours = [],
      weights = [];
    simplified.forEach((points, index) => {
      if (kept + points.length > maxPoints) return;
      contours.push(
        points.map(([x, y]) => [Math.round((x * 153600) / width) / 100, Math.round((y * 102400) / height) / 100])
      );
      weights.push(Math.round(rank(importance(selected[index])) * 100) / 100);
      kept += points.length;
    });
    return { contours, weights };
  }

  const api = { vectorize };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else scope.Vectorize = api;
})(globalThis);
