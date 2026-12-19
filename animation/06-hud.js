// HUD：左上角文字的逐帧内容与合成层动画
function createHud(services) {
  const { duration, syncPhase, ratio, timecode, smooth, progress } = services.setup;
  const { phaseAnimations } = services.closing;
  // HUD text for timeline time t (ms). Shared by the compositor glyphs and the fallback.
  function hudText(t) {
    const pictureReady = typeof window !== 'undefined' && window.ZL_PRELUDE_WINDOWS_TRY_CLOSE ? '上色完成' : '画面就绪';
    const s = t / 1000,
      p = progress(t),
      color = smooth((s - 3.1) / 0.24);
    return {
      ratio: `${(p * 100).toFixed(2).padStart(5, '0')}%`,
      phase: s < 3.1 ? '勾勒轮廓' : color < 1 ? '填充色彩' : p < 1 ? '合成画面' : pictureReady,
      timecode: `00:${String(Math.floor(s)).padStart(2, '0')}:${String(Math.floor((s % 1) * 30)).padStart(2, '0')}`
    };
  }
  // Stacked glyphs keep the alignment of the widest character. Compositor steps
  // update the ratio, phase and timecode even when the main thread stalls.
  const hudStepMs = 1000 / 30;
  function hudKeyframes(values, value) {
    const frames = [];
    let last = null;
    values.forEach((current, index) => {
      const opacity = current === value ? 1 : 0;
      if (opacity === last) return;
      last = opacity;
      frames.push({ offset: Math.min(1, (index * hudStepMs) / duration), opacity, easing: 'steps(1, end)' });
    });
    frames[0].offset = 0;
    if (frames.at(-1).offset < 1) frames.push({ offset: 1, opacity: last });
    return frames;
  }
  // texts[i] is what `node` shows during step i. whole: one stack for the whole text
  // (a left-aligned label); otherwise one stack per changing character, aligned right.
  function stackText(node, texts, whole) {
    const doc = node.ownerDocument,
      width = Math.max(...texts.map(text => text.length)),
      columns = whole
        ? [texts]
        : Array.from({ length: width }, (_, i) => texts.map(text => text.padStart(width, '\u0000')[i]));
    const parts = [],
      animations = [];
    for (const column of columns) {
      const values = [...new Set(column)];
      if (values.length === 1) {
        if (values[0] !== '\u0000') parts.push(doc.createTextNode(values[0]));
        continue;
      }
      const cell = doc.createElement('span'),
        sizer = doc.createElement('span');
      cell.className = 'hud-cell';
      sizer.className = 'hud-sizer';
      sizer.textContent = values.filter(v => v !== '\u0000').reduce((a, b) => (b.length > a.length ? b : a), '');
      cell.append(sizer);
      for (const value of values) {
        if (value === '\u0000') continue;
        const glyph = doc.createElement('span');
        glyph.className = 'hud-glyph';
        glyph.textContent = value;
        cell.append(glyph);
        animations.push([glyph, hudKeyframes(column, value)]);
      }
      parts.push(cell);
    }
    node.replaceChildren(...parts);
    return animations;
  }
  function createHudAnimations(options) {
    const steps = Math.ceil(duration / hudStepMs) + 1,
      // Sampled just inside each step, so a step boundary never rounds to its neighbour.
      samples = Array.from({ length: steps }, (_, i) => hudText(Math.min(duration, i * hudStepMs + 0.5)));
    const glyphs = [
      ...stackText(
        ratio,
        samples.map(sample => sample.ratio)
      ),
      ...stackText(
        syncPhase,
        samples.map(sample => sample.phase),
        true
      ),
      ...stackText(
        timecode,
        samples.map(sample => sample.timecode)
      )
    ];
    for (const [glyph, keyframes] of glyphs) phaseAnimations.push(glyph.animate(keyframes, options));
    services.closing.hudComposited = true;
  }
  return { hudText, createHudAnimations };
}
