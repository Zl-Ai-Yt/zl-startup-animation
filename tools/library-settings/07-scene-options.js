// 场景选项表单：作者 project.json 里的选项、条件显示和取值
function createProperties(services) {
  const { $ } = services.model;
  // ---- Scene options: the author's project.json properties, previewed live ----
  const optionText = (name, definition) => {
    const text = String(definition.text || '')
      .replace(/<[^>]*>/g, '')
      .trim();
    return !text || /^ui_/.test(text) ? name : text;
  };
  // Wallpaper Engine conditions: "name.value <op> literal" joined by && / ||, with ! and
  // parentheses. Parsed, never evaluated as code; anything unrecognised keeps the row visible.
  function conditionMet(expression, read) {
    const list =
      String(expression).match(
        /\|\||&&|===|!==|==|!=|>=|<=|[()!<>]|"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|-?\d+(?:\.\d+)?|[A-Za-z_][\w.]*/g
      ) || [];
    let index = 0;
    const peek = () => list[index],
      next = () => list[index++],
      fail = () => {
        throw new Error('condition');
      };
    function primary() {
      const token = next();
      if (token === undefined) fail();
      if (token === '(') {
        const value = or();
        if (next() !== ')') fail();
        return value;
      }
      if (token === '!') return !primary();
      if (/^-?\d/.test(token)) return Number(token);
      if (/^["']/.test(token)) return token.slice(1, -1);
      if (token === 'true') return true;
      if (token === 'false') return false;
      const [name, field, ...rest] = token.split('.');
      if (rest.length || (field !== undefined && field !== 'value')) fail();
      return read(name);
    }
    function compare() {
      const left = primary(),
        op = peek();
      if (!['==', '===', '!=', '!==', '>', '<', '>=', '<='].includes(op)) return left;
      next();
      const right = primary();
      if (op === '==' || op === '===') return String(left) === String(right);
      if (op === '!=' || op === '!==') return String(left) !== String(right);
      const a = Number(left),
        b = Number(right);
      return op === '>' ? a > b : op === '<' ? a < b : op === '>=' ? a >= b : a <= b;
    }
    function and() {
      let value = compare();
      while (peek() === '&&') {
        next();
        const right = compare();
        value = value && right;
      }
      return value;
    }
    function or() {
      let value = and();
      while (peek() === '||') {
        next();
        const right = and();
        value = value || right;
      }
      return value;
    }
    try {
      const value = or();
      return index === list.length ? !!value : true;
    } catch {
      return true;
    }
  }
  function optionValue(name) {
    const definition = services.model.options?.definitions?.[name];
    if (!definition) return undefined;
    return Object.hasOwn(services.model.options.values, name) ? services.model.options.values[name] : definition.value;
  }
  function hexColor(value) {
    return (
      '#' +
      String(value || '1 1 1')
        .split(/\s+/)
        .slice(0, 3)
        .map(Number)
        .map(n =>
          Math.round(Math.max(0, Math.min(1, Number.isFinite(n) ? n : 1)) * 255)
            .toString(16)
            .padStart(2, '0')
        )
        .join('')
    );
  }
  function colorFromHex(hex) {
    return [1, 3, 5].map(i => +(parseInt(hex.slice(i, i + 2), 16) / 255).toFixed(5)).join(' ');
  }
  function previewStatus(text, error = false) {
    const node = $('options-preview-status');
    node.textContent = text;
    node.classList.toggle('error', error);
  }
  function setOption(name, value) {
    const definition = services.model.options.definitions[name];
    if (String(value) === String(definition.value)) delete services.model.options.values[name];
    else services.model.options.values[name] = value;
    services.model.options.dirty = true;
    updateOptionStates();
    services.dialog.schedulePreview();
  }
  function updateOptionStates() {
    if (!services.model.options) return;
    const definitions = services.model.options.definitions || {};
    for (const node of $('options-form').querySelectorAll('[data-option]')) {
      const name = node.dataset.option,
        definition = definitions[name];
      node.hidden = !!definition?.condition && !conditionMet(definition.condition, optionValue);
      node.classList.toggle('changed', Object.hasOwn(services.model.options.values, name));
    }
    $('options-save').disabled = services.model.busy || services.model.saving || !services.model.options.dirty;
    $('options-reset').disabled =
      services.model.busy ||
      services.model.saving ||
      (!Object.keys(services.model.options.values).length &&
        (!services.model.options.customInteractions || services.model.options.resetInteractions) &&
        JSON.stringify([...(services.model.options.selected || [])].sort()) ===
          JSON.stringify(services.effects.defaultEffects().sort()));
  }
  return { optionText, optionValue, hexColor, colorFromHex, previewStatus, setOption, updateOptionStates };
}
