'use strict';
/* global M913, MouseLink */

const $ = (id) => document.getElementById(id);
const hex2 = (n) => n.toString(16).padStart(2, '0');
const clone = (o) => JSON.parse(JSON.stringify(o));
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

const state = {
  link: null,
  mem: null, // raw bytes 0x00..0x9f as last read
  dev: null, // settings as last read from the mouse
  draft: null, // settings as edited in the UI
  selected: 7, // button index being edited (left click)
  busy: false,
  timer: null,
};

// ---------------------------------------------------------------- utilities

function log(msg, cls = '') {
  const el = $('log');
  const line = document.createElement('div');
  if (cls) line.className = cls;
  line.textContent = `${new Date().toLocaleTimeString()}  ${msg}`;
  el.appendChild(line);
  while (el.childNodes.length > 400) el.removeChild(el.firstChild);
  el.scrollTop = el.scrollHeight;
}

let toastTimer;
function toast(msg, err = false) {
  const t = $('toast');
  t.textContent = msg;
  t.className = 'toast' + (err ? ' err' : '');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.add('hidden'), err ? 7000 : 3500);
  if (err) log(msg, 'err');
}

function setBusy(b) {
  state.busy = b;
  for (const id of ['btn-apply', 'btn-discard', 'btn-reload', 'btn-backup']) $(id).disabled = b;
}

const rgbToHex = ([r, g, b]) => '#' + [r, g, b].map(hex2).join('');
const hexToRgb = (h) => [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16));
const modsKey = (mods) => JSON.stringify(mods || []);

function keyLabel(k) {
  if (!k) return 'Keyboard key';
  const mods = (k.mods || []).map((m) => (M913.KEY_NAMES.get(m) || hex2(m)).replace(/^Left /, ''));
  return [...mods, M913.KEY_NAMES.get(k.key) || `0x${hex2(k.key)}`].join(' + ');
}

const codeName = (c) => M913.KEY_NAMES.get(c) || `0x${hex2(c)}`;

/** Short summary of a macro: the keys it presses, in order. */
function macroSummary(m) {
  if (!m) return 'Macro';
  if (m.empty) return 'Macro (empty)';
  const presses = m.events.filter((e) => M913.isPress(e.type))
    .map((e) => (M913.isMouseEvent(e.type) ? M913.MOUSE_NAMES.get(e.code) || 'Mouse' : codeName(e.code)));
  if (!presses.length) return `Macro (${m.events.length} steps)`;
  return presses.length > 3 ? `${presses.slice(0, 3).join(', ')}…` : presses.join(', ');
}

function actionLabel(btn) {
  const a = M913.actionFromBytes(btn.bytes);
  if (!a) return `Unknown (${btn.bytes.map(hex2).join(' ')})`;
  if (a.id === 'key') return keyLabel(btn.key);
  if (a.id === 'macro') return `Macro: ${macroSummary(btn.macro)}`;
  return a.name;
}

// ---------------------------------------------------------------- connection

const FILTERS = [0xff01, 0xff02, 0xff03, 0xff04].map((usagePage) => ({ vendorId: M913.VENDOR_ID, usagePage }));

async function findConfigDevice(extra = []) {
  const granted = await navigator.hid.getDevices();
  const found = [...extra, ...granted].filter((d) => d.vendorId === M913.VENDOR_ID && MouseLink.isConfigInterface(d));
  // Prefer the USB cable: while it is plugged in, the receiver reports the mouse as not linked.
  return found.find((d) => d.productId === 0xfa08) || found[0] || null;
}

async function connect(device) {
  if (state.link) await disconnect();
  const link = new MouseLink(device, log);
  try {
    await link.open();
  } catch (e) {
    toast(`Could not open the mouse: ${e.message}`, true);
    return;
  }
  state.link = link;
  const conn = M913.PRODUCTS[device.productId] || `PID 0x${device.productId.toString(16)}`;
  $('device-line').textContent = `Redragon M913 Impact Elite · ${conn}`;
  $('stat-conn').textContent = conn;
  $('diag-collections').textContent = link.describe().join('\n');
  $('btn-connect').textContent = 'Disconnect';
  $('welcome').classList.add('hidden');
  $('app').classList.remove('hidden');
  $('battery').classList.remove('hidden');
  await loadFromMouse();
  clearInterval(state.timer);
  state.timer = setInterval(poll, 60_000);
}

async function disconnect() {
  clearInterval(state.timer);
  if (state.link) await state.link.close();
  Object.assign(state, { link: null, dev: null, draft: null, mem: null });
  $('device-line').textContent = 'No mouse connected';
  $('btn-connect').textContent = 'Connect mouse';
  $('welcome').classList.remove('hidden');
  $('app').classList.add('hidden');
  $('battery').classList.add('hidden');
  $('savebar').classList.add('hidden');
}

async function onConnectClick() {
  if (state.link) return disconnect();
  try {
    const picked = await navigator.hid.requestDevice({ filters: FILTERS });
    if (!picked.length) return;
    const dev = await findConfigDevice(picked);
    if (!dev) return toast('That device has no M913 configuration interface. Pick the “2.4G Wireless Receiver”.', true);
    await connect(dev);
  } catch (e) {
    toast(e.message, true);
  }
}

// ---------------------------------------------------------------- reading

function ledFromMem(m) {
  const color = m.slice(0x54, 0x57);
  const modeByte = m[0x58];
  const effect = m[0x5c];
  let mode = 'static';
  if (modeByte === 0x00) mode = 'off';
  else if (modeByte === 0x03) mode = 'rainbow';
  else if (effect === 0x03) mode = 'breathing';
  return { mode, color, bright: m[0x5a] };
}

async function loadFromMouse() {
  const L = state.link;
  if (!L) return;
  setBusy(true);
  try {
    const m = await L.readRange(0x00, 0xa0);
    state.mem = m;
    const dev = {
      rate: m[M913.ADDR.REPORT_RATE],
      dpiCount: m[M913.ADDR.DPI_COUNT],
      active: m[M913.ADDR.ACTIVE_DPI],
      dpiRaw: [], dpi: [], colors: [], buttons: [],
      led: ledFromMem(m),
    };
    for (let i = 0; i < 5; i++) {
      const code = m[M913.ADDR.DPI_VALUES + i * 4];
      dev.dpiRaw.push(code);
      dev.dpi.push(M913.codeToDpi(code));
      dev.colors.push(m.slice(M913.ADDR.DPI_COLORS + i * 4, M913.ADDR.DPI_COLORS + i * 4 + 3));
    }
    for (let i = 0; i < 16; i++) {
      const bytes = m.slice(M913.ADDR.BUTTONS + i * 4, M913.ADDR.BUTTONS + i * 4 + 4);
      const kind = M913.actionFromBytes(bytes)?.id;
      const entry = { bytes, key: null };
      if (kind === 'key') {
        entry.key = M913.parseKeyBlob(await L.readRange(M913.ADDR.KEY_BLOBS + i * 0x20, 20));
      } else if (kind === 'macro') {
        entry.macro = await readMacro(L, bytes[1]);
      }
      dev.buttons.push(entry);
    }
    state.dev = dev;
    state.draft = clone(dev);
    log('Settings read from mouse');
    renderAll();
    await poll();
  } catch (e) {
    toast(`Reading settings failed: ${e.message}. Is the mouse awake? Move it, then press “Re-read from mouse”.`, true);
  } finally {
    setBusy(false);
  }
}

/** Raw bytes of a macro slot, only as far as it is used. */
async function readMacroBytes(L, slot) {
  const base = M913.macroAddr(slot);
  const head = await L.readRange(base, M913.MACRO_EVENTS_AT + 1);
  const count = head[M913.MACRO_EVENTS_AT];
  if (count === 0xff || count === 0) return head;
  const maxEvents = Math.floor((M913.MACRO_SIZE - M913.MACRO_EVENTS_AT - 2) / 5);
  const len = M913.macroUsedLength(Math.min(count, maxEvents));
  return head.concat(await L.readRange(base + head.length, len - head.length));
}

async function readMacro(L, slot) {
  return { slot, ...M913.parseMacro(await readMacroBytes(L, slot)) };
}

/** Battery + active DPI. Read-only; runs every minute. */
async function poll() {
  const L = state.link;
  if (!L) return;
  try {
    const b = await L.battery();
    renderBattery(b);
  } catch (e) {
    log(`Battery read failed: ${e.message}`, 'warn');
  }
  try {
    const [active] = await L.read(M913.ADDR.ACTIVE_DPI, 2);
    if (state.dev && active < 5) { state.dev.active = active; renderStats(); }
  } catch { /* not important */ }
}

// ---------------------------------------------------------------- rendering

function renderAll() {
  renderStats();
  renderDpi();
  renderButtons();
  renderLed();
  renderSavebar();
}

function renderBattery({ raw, percent, charging }) {
  const fill = $('battery-fill');
  $('battery').classList.toggle('charging', !!charging);
  $('stat-battery-label').textContent = charging ? 'Battery · ⚡ Charging' : 'Battery';
  if (percent == null) {
    $('battery-text').textContent = '?';
    $('stat-battery').textContent = '?';
    $('stat-battery-sub').textContent = `Unexpected value ${raw}`;
    return;
  }
  $('battery-text').textContent = `${percent}%`;
  $('stat-battery').textContent = `${percent}%`;
  const coarse = raw <= 10;
  $('stat-battery-sub').textContent = (coarse ? `Level ${raw}/10 (mouse reports in 10% steps) · ` : '') +
    `updated ${new Date().toLocaleTimeString()}`;
  $('battery').title = (coarse ? `Battery level ${raw} of 10, as reported by the mouse` : 'Battery') +
    (charging ? ' — cable plugged in, charging' : '');
  fill.style.width = `${Math.max(4, percent)}%`;
  fill.style.background = percent <= 20 ? 'var(--accent)' : percent <= 40 ? 'var(--warn)' : 'var(--ok)';
}

function renderStats() {
  const d = state.dev;
  if (!d) return;
  const dpi = d.dpi[d.active];
  $('stat-dpi').textContent = dpi ? dpi.toLocaleString() : '--';
  $('stat-dpi-sub').textContent = `Level ${d.active + 1} of ${d.dpiCount}`;

  const sel = $('rate');
  sel.innerHTML = '';
  const opts = Object.entries(M913.REPORT_RATES).map(([code, hz]) => [Number(code), `${hz} Hz`]);
  if (!(state.draft.rate in M913.REPORT_RATES)) opts.push([state.draft.rate, `Unknown (0x${hex2(state.draft.rate)})`]);
  for (const [code, name] of opts) sel.add(new Option(name, code, false, code === state.draft.rate));
}

function renderDpi() {
  const list = $('dpi-list');
  list.innerHTML = '';
  const d = state.draft;
  for (let i = 0; i < 5; i++) {
    const enabled = i < d.dpiCount;
    const row = document.createElement('div');
    row.className = 'dpi-row' + (enabled ? '' : ' disabled') + (i === state.dev.active ? ' active' : '');

    const lvl = document.createElement('label');
    lvl.className = 'lvl';
    const cb = document.createElement('input');
    cb.type = 'checkbox';
    cb.checked = enabled;
    cb.disabled = i === 0; // level 1 is always on
    cb.title = i === 0 ? 'Level 1 is always on' : '';
    cb.onchange = () => { d.dpiCount = cb.checked ? i + 1 : i; renderDpi(); renderSavebar(); };
    lvl.append(cb, `Level ${i + 1}`);

    const range = document.createElement('input');
    range.type = 'range';
    range.min = 100; range.max = 16000; range.step = 100;
    range.value = d.dpi[i] ?? 100;

    const num = document.createElement('input');
    num.type = 'number';
    num.min = 100; num.max = 16000; num.step = 100;
    num.value = d.dpi[i] ?? '';
    num.placeholder = `raw 0x${hex2(d.dpiRaw[i])}`;

    const setDpi = (v, fromNum) => {
      v = Math.min(16000, Math.max(100, Math.round(Number(v) / 100) * 100));
      if (!Number.isFinite(v)) return;
      d.dpi[i] = v;
      if (fromNum) range.value = v; else num.value = v;
      renderSavebar();
    };
    range.oninput = () => setDpi(range.value, false);
    num.onchange = () => { setDpi(num.value, true); num.value = d.dpi[i]; };

    const color = document.createElement('input');
    color.type = 'color';
    color.title = 'Indicator colour for this level';
    color.value = rgbToHex(d.colors[i]);
    color.oninput = () => { d.colors[i] = hexToRgb(color.value); renderSavebar(); };

    row.append(lvl, range, num, color);
    list.append(row);
  }
}

function renderButtons() {
  const top = $('map-top');
  const side = $('map-side');
  top.innerHTML = '';
  side.innerHTML = '';
  const topOrder = [7, 6, 10, 11]; // left, right, middle, fire
  const sideOrder = [0, 1, 2, 3, 4, 5, 8, 9, 12, 13, 14, 15]; // side keys 1..12
  const make = (idx) => {
    const info = M913.BUTTONS[idx];
    const b = document.createElement('button');
    const changed = !same(state.draft.buttons[idx], state.dev.buttons[idx]);
    b.className = 'mbtn' + (idx === state.selected ? ' sel' : '') + (changed ? ' changed' : '');
    const n = document.createElement('span');
    n.className = 'n';
    n.textContent = /^\d+$/.test(info.label) ? `Side ${info.label}` : info.label;
    const a = document.createElement('span');
    a.className = 'a';
    a.textContent = actionLabel(state.draft.buttons[idx]);
    b.title = a.textContent;
    b.append(n, a);
    b.dataset.idx = idx;
    b.onclick = () => { if (idx !== state.selected) stopRecording(); state.selected = idx; renderButtons(); };
    return b;
  };
  topOrder.forEach((i) => top.append(make(i)));
  sideOrder.forEach((i) => side.append(make(i)));
  renderEditor();
}

function renderEditor() {
  const ed = $('button-editor');
  ed.innerHTML = '';
  const idx = state.selected;
  const info = M913.BUTTONS[idx];
  const btn = state.draft.buttons[idx];
  const orig = state.dev.buttons[idx];
  const action = M913.actionFromBytes(btn.bytes);

  const h = document.createElement('h2');
  h.textContent = /^\d+$/.test(info.label) ? `Side button ${info.label}` : info.label;
  ed.append(h);

  // action
  const aLab = document.createElement('label');
  aLab.textContent = 'Action';
  const aSel = document.createElement('select');
  if (!action) aSel.add(new Option(actionLabel(btn), '__unknown', true, true));
  const groups = new Map();
  for (const a of M913.ACTIONS) {
    if (!groups.has(a.group)) {
      const og = document.createElement('optgroup');
      og.label = a.group;
      groups.set(a.group, og);
      aSel.append(og);
    }
    groups.get(a.group).append(new Option(a.name, a.id, false, action?.id === a.id));
  }
  aSel.onchange = () => {
    stopRecording();
    const a = M913.ACTIONS.find((x) => x.id === aSel.value);
    if (!a) return;
    if (a.id === 'macro') {
      // Re-use the button's existing macro if it had one, otherwise start an empty one.
      state.draft.buttons[idx] = M913.actionFromBytes(orig.bytes)?.id === 'macro' ? clone(orig) : newMacroButton(idx);
      renderButtons();
      renderSavebar();
      return;
    }
    let bytes = a.bytes.slice();
    // keep the mouse's own fire speed/count settings
    if (a.id === 'fire' && M913.actionFromBytes(orig.bytes)?.id === 'fire') bytes = orig.bytes.slice();
    state.draft.buttons[idx] = {
      bytes,
      key: a.id === 'key' ? (btn.key || orig.key || { key: 0x04, mods: [] }) : null,
    };
    renderButtons();
    renderSavebar();
  };
  aLab.append(aSel);
  ed.append(aLab);

  // keyboard key
  if (action?.id === 'key') {
    const k = btn.key || { key: 0x04, mods: [] };
    const kLab = document.createElement('label');
    kLab.textContent = 'Key';
    const kSel = keySelect(k.key);
    kLab.append(kSel);

    const mLab = document.createElement('label');
    mLab.textContent = 'Hold with (experimental)';
    const mSel = document.createElement('select');
    const mods = M913.MODIFIERS.map(([name, v]) => [name, v === 0 ? [] : [].concat(v)]);
    if (!mods.some(([, v]) => modsKey(v) === modsKey(k.mods))) mods.push([keyLabel({ key: 0, mods: k.mods }).replace(/ \+ 0x00$/, ''), k.mods]);
    mods.forEach(([name, v], i) => mSel.add(new Option(name, i, false, modsKey(v) === modsKey(k.mods))));
    mLab.append(mSel);

    const update = () => {
      btn.key = { key: Number(kSel.value), mods: mods[Number(mSel.value)][1] };
      renderButtons();
      renderSavebar();
    };
    kSel.onchange = update;
    mSel.onchange = update;
    ed.append(kLab, mLab);
    const hint = document.createElement('p');
    hint.className = 'hint';
    hint.textContent = 'Single keys use the known format. Key combinations use the same format with extra key events, and may not work on every firmware.';
    ed.append(hint);
  }

  if (action?.id === 'macro') {
    if (!btn.macro) btn.macro = { slot: btn.bytes[1], name: '', events: [] };
    renderMacroEditor(ed, idx, btn);
  }

  if (idx === 7 && action?.id !== 'left') {
    const w = document.createElement('p');
    w.className = 'warn';
    w.textContent = 'Careful: this takes left click off the left button. Map another button to Left click first, or you won’t be able to click.';
    ed.append(w);
  }

  if (!same(btn, orig)) {
    const reset = document.createElement('button');
    reset.className = 'btn ghost small';
    reset.textContent = `Undo (was: ${actionLabel(orig)})`;
    reset.onclick = () => { stopRecording(); state.draft.buttons[idx] = clone(orig); renderButtons(); renderSavebar(); };
    ed.append(reset);
  }
}

// ---------------------------------------------------------------- macro editor

const DEFAULT_DELAY = 10;

function keySelect(selected) {
  const sel = document.createElement('select');
  if (!M913.KEY_NAMES.has(selected)) sel.add(new Option(`0x${hex2(selected)}`, selected, true, true));
  for (const [group, keys] of M913.KEY_GROUPS) {
    const og = document.createElement('optgroup');
    og.label = group;
    for (const [name, code] of keys) og.append(new Option(name, code, false, code === selected));
    sel.append(og);
  }
  return sel;
}

/** Macro slot for a button: its own index, unless another button already uses it. */
function pickMacroSlot(idx) {
  const used = new Set(state.draft.buttons
    .filter((b, i) => i !== idx && M913.actionFromBytes(b.bytes)?.id === 'macro')
    .map((b) => b.bytes[1]));
  if (!used.has(idx)) return idx;
  for (let s = 0; s < 16; s++) if (!used.has(s)) return s;
  return idx;
}

function newMacroButton(idx) {
  const slot = pickMacroSlot(idx);
  const info = M913.BUTTONS[idx];
  return {
    bytes: M913.rec(0x06, slot, 0x01),
    key: null,
    macro: { slot, name: /^\d+$/.test(info.label) ? `Side ${info.label}` : info.label, events: [] },
  };
}

function macroChanged() {
  renderSavebar();
  // refresh the label in the button grid without rebuilding the editor
  renderButtonLabels();
}

function renderButtonLabels() {
  document.querySelectorAll('.mbtn').forEach((b) => {
    const idx = Number(b.dataset.idx);
    const label = actionLabel(state.draft.buttons[idx]);
    b.querySelector('.a').textContent = label;
    b.title = label;
    b.classList.toggle('changed', !same(state.draft.buttons[idx], state.dev.buttons[idx]));
  });
}

function mouseSelect(selected) {
  const sel = document.createElement('select');
  if (!M913.MOUSE_NAMES.has(selected)) sel.add(new Option(`0x${hex2(selected)}`, selected, true, true));
  for (const [name, code] of M913.MOUSE_BUTTONS) sel.add(new Option(name, code, false, code === selected));
  return sel;
}

const STEP_TYPES = [
  ['Key press', M913.EV.KEY_DOWN], ['Key release', M913.EV.KEY_UP],
  ['Mouse press', M913.EV.MOUSE_DOWN], ['Mouse release', M913.EV.MOUSE_UP],
];

const clampDelay = (v) => Math.max(M913.MACRO_MIN_DELAY, Math.min(65535, Math.round(Number(v) || 0)));

/** Repeat setting = third byte of the button binding [0x06, slot, repeat, ck]. */
function renderRepeat(box, btn) {
  const R = M913.MACRO_REPEAT;
  const cur = btn.bytes[2];
  const mode = cur === R.HOLD ? 'hold' : cur === R.UNTIL_KEY ? 'until' : cur > 1 ? 'count' : 'once';
  const row = document.createElement('div');
  row.className = 'row';
  const lab = document.createElement('label');
  lab.className = 'grow';
  lab.textContent = 'When the button is pressed';
  const sel = document.createElement('select');
  [['once', 'Play once'], ['count', 'Play a number of times'], ['hold', 'Repeat while the button is held'],
    ['until', 'Repeat until any key is pressed']].forEach(([v, n]) => sel.add(new Option(n, v, false, v === mode)));
  lab.append(sel);
  row.append(lab);

  const set = (value) => {
    btn.bytes = M913.rec(0x06, btn.bytes[1], value);
    macroChanged();
  };
  if (mode === 'count') {
    const cLab = document.createElement('label');
    cLab.textContent = 'Times';
    const n = document.createElement('input');
    n.type = 'number';
    n.min = 2; n.max = R.MAX_COUNT;
    n.value = cur;
    n.style.width = '80px';
    n.onchange = () => {
      const v = Math.max(2, Math.min(R.MAX_COUNT, Math.round(Number(n.value) || 2)));
      n.value = v;
      set(v);
    };
    cLab.append(n);
    row.append(cLab);
  }
  sel.onchange = () => {
    set({ once: 1, count: 2, hold: R.HOLD, until: R.UNTIL_KEY }[sel.value]);
    renderEditor();
  };
  box.append(row);
}

function renderMacroEditor(ed, idx, btn) {
  const m = btn.macro;
  const box = document.createElement('div');
  box.className = 'macro-box';

  // name
  const nLab = document.createElement('label');
  nLab.textContent = `Name (stored on the mouse, up to ${M913.MACRO_NAME_MAX} characters)`;
  const nIn = document.createElement('input');
  nIn.type = 'text';
  nIn.maxLength = M913.MACRO_NAME_MAX;
  nIn.value = m.name;
  nIn.oninput = () => { m.name = nIn.value; macroChanged(); };
  nLab.append(nIn);
  box.append(nLab);

  renderRepeat(box, btn);

  // steps
  const count = document.createElement('span');
  count.className = 'hint';
  count.textContent = `${m.events.length} / ${M913.MACRO_MAX_EVENTS} steps · slot ${m.slot + 1}`;
  box.append(count);

  const list = document.createElement('div');
  list.className = 'macro-steps';
  m.events.forEach((e, i) => {
    const row = document.createElement('div');
    row.className = 'step';
    const num = document.createElement('span');
    num.className = 'step-n';
    num.textContent = i + 1;

    const tSel = document.createElement('select');
    for (const [name, type] of STEP_TYPES) tSel.add(new Option(name, type, false, e.type === type));
    if (!STEP_TYPES.some(([, t]) => t === e.type)) tSel.add(new Option(`0x${hex2(e.type)}`, e.type, true, true));
    tSel.onchange = () => {
      const type = Number(tSel.value);
      const kindChanged = M913.isMouseEvent(type) !== M913.isMouseEvent(e.type);
      e.type = type;
      if (kindChanged) e.code = M913.isMouseEvent(type) ? 0x01 : 0x04;
      renderEditor();
      macroChanged();
    };

    const cSel = M913.isMouseEvent(e.type) ? mouseSelect(e.code) : keySelect(e.code);
    cSel.onchange = () => { e.code = Number(cSel.value); macroChanged(); };

    const dIn = document.createElement('input');
    dIn.type = 'number';
    dIn.min = M913.MACRO_MIN_DELAY; dIn.max = 65535;
    dIn.value = e.delay;
    dIn.title = `Wait after this step, in milliseconds (minimum ${M913.MACRO_MIN_DELAY})`;
    dIn.onchange = () => { e.delay = clampDelay(dIn.value); dIn.value = e.delay; macroChanged(); };
    const ms = document.createElement('span');
    ms.className = 'hint';
    ms.textContent = 'ms';

    const tool = (label, title, fn, disabled = false) => {
      const b = document.createElement('button');
      b.className = 'btn ghost small icon';
      b.textContent = label;
      b.title = title;
      b.disabled = disabled;
      b.onclick = () => { fn(); renderEditor(); macroChanged(); };
      return b;
    };
    row.append(num, tSel, cSel, dIn, ms,
      tool('↑', 'Move up', () => m.events.splice(i - 1, 0, ...m.events.splice(i, 1)), i === 0),
      tool('↓', 'Move down', () => m.events.splice(i + 1, 0, ...m.events.splice(i, 1)), i === m.events.length - 1),
      tool('✕', 'Delete step', () => m.events.splice(i, 1)));
    list.append(row);
  });
  if (!m.events.length) {
    const empty = document.createElement('p');
    empty.className = 'hint';
    empty.textContent = 'No steps yet. Add key taps or clicks below, or press Record.';
    list.append(empty);
  }
  box.append(list);

  // quick add: key tap, mouse click
  const addRow = (sel, label, down, up) => {
    const row = document.createElement('div');
    row.className = 'row';
    const b = document.createElement('button');
    b.className = 'btn small';
    b.textContent = label;
    b.onclick = () => {
      const code = Number(sel.value);
      if (m.events.length + 2 > M913.MACRO_MAX_EVENTS) return toast('The macro is full.', true);
      m.events.push({ type: down, code, delay: DEFAULT_DELAY }, { type: up, code, delay: DEFAULT_DELAY });
      renderEditor();
      macroChanged();
    };
    row.append(sel, b);
    box.append(row);
  };
  addRow(keySelect(0x04), '+ Add key tap', M913.EV.KEY_DOWN, M913.EV.KEY_UP);
  addRow(mouseSelect(0x01), '+ Add click', M913.EV.MOUSE_DOWN, M913.EV.MOUSE_UP);

  // recording
  const rec = document.createElement('div');
  rec.className = 'row';
  const recBtn = document.createElement('button');
  const recording = state.recording?.idx === idx;
  recBtn.className = 'btn small' + (recording ? ' primary' : '');
  recBtn.textContent = recording ? '■ Stop recording' : '● Record';
  recBtn.onclick = () => { if (recording) stopRecording(); else startRecording(idx); renderEditor(); };
  const delays = document.createElement('label');
  delays.className = 'check inline';
  const dCb = document.createElement('input');
  dCb.type = 'checkbox';
  dCb.checked = state.recordDelays;
  dCb.onchange = () => { state.recordDelays = dCb.checked; };
  delays.append(dCb, 'Record real delays');
  const clear = document.createElement('button');
  clear.className = 'btn ghost small';
  clear.textContent = 'Clear all';
  clear.disabled = !m.events.length;
  clear.onclick = () => { m.events.length = 0; renderEditor(); macroChanged(); };
  rec.append(recBtn, delays, clear);
  box.append(rec);

  if (recording) {
    const pad = document.createElement('div');
    pad.className = 'record-pad';
    pad.textContent = 'Recording: type on your keyboard, and click inside this box to record mouse buttons (left, right, middle, back, forward). Click Stop when you’re done.';
    pad.addEventListener('mousedown', onRecordMouse);
    pad.addEventListener('mouseup', onRecordMouse);
    pad.addEventListener('contextmenu', (e) => e.preventDefault());
    pad.addEventListener('auxclick', (e) => e.preventDefault());
    box.append(pad);
  }

  const problem = M913.checkMacro(m.events);
  if (problem && m.events.length) {
    const p = document.createElement('p');
    p.className = 'warn';
    p.textContent = problem;
    box.append(p);
  }

  const note = document.createElement('p');
  note.className = 'hint';
  note.textContent = `Delays are in milliseconds; the mouse doesn’t go below ${M913.MACRO_MIN_DELAY} ms.`;
  box.append(note);

  ed.append(box);
}

// recording: capture keyboard events (whole page) and mouse buttons (record pad) while active
state.recordDelays = true;
state.recording = null;

function startRecording(idx) {
  stopRecording();
  state.recording = { idx, last: 0 };
  window.addEventListener('keydown', onRecordKey, true);
  window.addEventListener('keyup', onRecordKey, true);
}

function stopRecording() {
  if (!state.recording) return;
  state.recording = null;
  window.removeEventListener('keydown', onRecordKey, true);
  window.removeEventListener('keyup', onRecordKey, true);
}

function recordEvent(type, code) {
  const r = state.recording;
  const m = r && state.draft.buttons[r.idx].macro;
  if (!m) return stopRecording();
  if (m.events.length >= M913.MACRO_MAX_EVENTS) {
    stopRecording();
    renderEditor();
    return toast('The macro is full, so recording stopped.', true);
  }
  const now = performance.now();
  const prev = m.events[m.events.length - 1];
  if (prev && r.last) prev.delay = state.recordDelays ? clampDelay(now - r.last) : DEFAULT_DELAY;
  r.last = now;
  m.events.push({ type, code, delay: DEFAULT_DELAY });
  renderEditor();
  macroChanged();
}

function onRecordKey(e) {
  if (!state.recording) return;
  e.preventDefault();
  e.stopPropagation();
  if (e.repeat) return;
  const code = M913.KEYBOARD_CODES[e.code];
  if (code == null) return toast(`That key (${e.code}) can’t be recorded.`, true);
  recordEvent(e.type === 'keydown' ? M913.EV.KEY_DOWN : M913.EV.KEY_UP, code);
}

// MouseEvent.button -> mouse bitmask used in macros
const MOUSE_EVENT_BUTTONS = { 0: 0x01, 1: 0x04, 2: 0x02, 3: 0x08, 4: 0x10 };

function onRecordMouse(e) {
  if (!state.recording) return;
  e.preventDefault(); // also stops back/forward from navigating
  const code = MOUSE_EVENT_BUTTONS[e.button];
  if (code == null) return;
  recordEvent(e.type === 'mousedown' ? M913.EV.MOUSE_DOWN : M913.EV.MOUSE_UP, code);
}

function renderLed() {
  const d = state.draft.led;
  const sel = $('led-mode');
  sel.innerHTML = '';
  for (const m of M913.LED_MODES) sel.add(new Option(m.name, m.id, false, m.id === d.mode));
  $('led-color').value = rgbToHex(d.color);
  $('led-bright').value = d.bright;
  $('led-color').disabled = d.mode === 'off' || d.mode === 'rainbow';
  $('led-bright').disabled = d.mode === 'off';
}

function changes() {
  const d = state.draft;
  const o = state.dev;
  if (!d || !o) return [];
  const out = [];
  if (d.rate !== o.rate) out.push('polling rate');
  if (d.dpiCount !== o.dpiCount) out.push('enabled DPI levels');
  if (!same(d.dpi, o.dpi)) out.push('DPI values');
  if (!same(d.colors, o.colors)) out.push('DPI colours');
  const nb = d.buttons.filter((b, i) => !same(b, o.buttons[i])).length;
  if (nb) out.push(`${nb} button${nb > 1 ? 's' : ''}`);
  if (!same(d.led, o.led)) out.push('lighting');
  return out;
}

function renderSavebar() {
  const c = changes();
  $('savebar').classList.toggle('hidden', c.length === 0);
  $('savebar-count').textContent = c.length ? `Changed: ${c.join(', ')}.` : '';
}

// ---------------------------------------------------------------- writing

async function writeLed(L, led) {
  const A = M913.ADDR;
  const [r, g, b] = led.color;
  if (led.mode === 'off') return L.writeRange(0x58, M913.rec(0x00));
  const mode = led.mode === 'rainbow' ? 0x03 : 0x01;
  await L.writeRange(A.LED, [...M913.rec(r, g, b), ...M913.rec(mode), ...M913.rec(led.bright)]);
  if (led.mode === 'breathing' || led.mode === 'rainbow') await L.writeRange(A.LED_EFFECT, M913.rec(0x03));
}

async function apply() {
  const L = state.link;
  const d = state.draft;
  const o = state.dev;
  if (!L || !d) return;
  const A = M913.ADDR;

  stopRecording();
  const isMacro = (b) => M913.actionFromBytes(b.bytes)?.id === 'macro';
  const macroWrites = [];
  for (let i = 0; i < 16; i++) {
    const b = d.buttons[i];
    if (!isMacro(b) || same(b, o.buttons[i])) continue;
    const problem = M913.checkMacro(b.macro?.events || []);
    if (problem) {
      state.selected = i;
      renderButtons();
      return toast(`${M913.BUTTONS[i].label.replace(/^(\d+)$/, 'Side button $1')}: ${problem} Nothing was saved.`, true);
    }
    macroWrites.push(b);
  }

  const hasLeft = d.buttons.some((b) => M913.actionFromBytes(b.bytes)?.id === 'left');
  if (!hasLeft && !confirm('No button is set to Left click. You may not be able to click after saving. Save anyway?')) return;

  setBusy(true);
  const intended = clone(d);
  try {
    // 1. keyboard-key actions, then the button table
    const btnChanged = d.buttons.some((b, i) => !same(b, o.buttons[i]));
    for (let i = 0; i < 16; i++) {
      const b = d.buttons[i];
      if (M913.actionFromBytes(b.bytes)?.id === 'key' && b.key && !same(b, o.buttons[i])) {
        await L.writeRange(A.KEY_BLOBS + i * 0x20, M913.buildKeyBlob(b.key.key, b.key.mods || []));
      }
    }
    for (const b of macroWrites) {
      await L.writeRange(M913.macroAddr(b.bytes[1]), M913.buildMacro(b.macro.name, b.macro.events));
    }
    if (btnChanged) await L.writeRange(A.BUTTONS, d.buttons.flatMap((b) => b.bytes));

    // 2. DPI
    if (!same(d.dpi, o.dpi)) {
      const codes = d.dpi.map((v, i) => (v == null ? o.dpiRaw[i] : M913.dpiToCode(v)));
      await L.writeRange(A.DPI_VALUES, codes.flatMap((c) => M913.rec(c, c, 0x00)));
    }
    if (!same(d.colors, o.colors)) await L.writeRange(A.DPI_COLORS, d.colors.flatMap((c) => M913.rec(...c)));
    if (d.dpiCount !== o.dpiCount) await L.writeRange(A.DPI_COUNT, M913.rec(d.dpiCount));

    // 3. lighting, polling rate
    if (!same(d.led, o.led)) await writeLed(L, d.led);
    if (d.rate !== o.rate) await L.writeRange(A.REPORT_RATE, M913.rec(d.rate));

    if ($('opt-commit').checked) await L.commit();
  } catch (e) {
    toast(`Saving failed: ${e.message}`, true);
    setBusy(false);
    await loadFromMouse();
    return;
  }
  setBusy(false);

  // read back and verify
  await loadFromMouse();
  if (!state.dev) return;
  const saved = state.draft;
  state.draft = intended;
  const left = changes();
  if (left.length) {
    toast(`The mouse acknowledged the save, but these didn’t read back as expected: ${left.join(', ')}.`, true);
  } else {
    state.draft = saved;
    toast('Saved to the mouse and verified.');
  }
  renderAll();
}

// ---------------------------------------------------------------- backup / restore

const RESTORE_RANGES = [[0x00, 2], [0x02, 2], [0x0c, 20], [0x2c, 20], [0x54, 12], [0x60, 64]];

async function backup() {
  const L = state.link;
  if (!L) return;
  setBusy(true);
  try {
    const low = await L.readRange(0x0000, 0xa0);
    const blobs = await L.readRange(0x0100, 0x200);
    const macros = {};
    for (let i = 0; i < 16; i++) {
      const b = low.slice(0x60 + i * 4, 0x64 + i * 4);
      if (M913.actionFromBytes(b)?.id === 'macro' && !(b[1] in macros)) {
        macros[b[1]] = (await readMacroBytes(L, b[1])).map(hex2).join('');
      }
    }
    const data = {
      app: 'Just Another Bad Mouse Hub',
      device: 'Redragon M913',
      productId: L.device.productId,
      created: new Date().toISOString(),
      regions: { '0x0000': low.map(hex2).join(''), '0x0100': blobs.map(hex2).join('') },
      macros, // slot -> used bytes of that macro slot
    };
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' }));
    a.download = `m913-backup-${new Date().toISOString().slice(0, 10)}.json`;
    a.click();
    URL.revokeObjectURL(a.href);
    toast('Backup downloaded.');
  } catch (e) {
    toast(`Backup failed: ${e.message}`, true);
  } finally {
    setBusy(false);
  }
}

async function restore(file) {
  const L = state.link;
  if (!L || !file) return;
  let low;
  let blobs;
  const macros = [];
  try {
    const data = JSON.parse(await file.text());
    const parse = (s) => (s.match(/../g) || []).map((h) => parseInt(h, 16));
    low = parse(data.regions['0x0000']);
    blobs = parse(data.regions['0x0100']);
    if (low.length !== 0xa0 || blobs.length !== 0x200 || low.some(Number.isNaN) || blobs.some(Number.isNaN)) throw new Error('wrong size');
    for (const [slot, hexStr] of Object.entries(data.macros || {})) {
      const bytes = parse(hexStr);
      const s = Number(slot);
      if (!Number.isInteger(s) || s < 0 || s > 15 || bytes.length > M913.MACRO_SIZE || bytes.some(Number.isNaN)) throw new Error(`bad macro ${slot}`);
      macros.push([s, bytes]);
    }
  } catch (e) {
    return toast(`That file is not a valid backup (${e.message}).`, true);
  }
  if (!confirm(`Restore settings from ${file.name}? This overwrites DPI, buttons, lighting and polling rate on the mouse.`)) return;
  setBusy(true);
  try {
    for (const [slot, bytes] of macros) await L.writeRange(M913.macroAddr(slot), bytes);
    for (let i = 0; i < 16; i++) {
      const bytes = low.slice(0x60 + i * 4, 0x64 + i * 4);
      if (M913.actionFromBytes(bytes)?.id === 'key') {
        await L.writeRange(0x100 + i * 0x20, blobs.slice(i * 0x20, i * 0x20 + 0x20));
      }
    }
    for (const [addr, len] of RESTORE_RANGES) await L.writeRange(addr, low.slice(addr, addr + len));
    if ($('opt-commit').checked) await L.commit();
    toast('Backup restored.');
  } catch (e) {
    toast(`Restore failed: ${e.message}`, true);
  } finally {
    setBusy(false);
    await loadFromMouse();
  }
}

// ---------------------------------------------------------------- wiring

function init() {
  $('btn-connect').onclick = onConnectClick;
  $('btn-reload').onclick = loadFromMouse;
  $('btn-apply').onclick = apply;
  $('btn-discard').onclick = () => { stopRecording(); state.draft = clone(state.dev); renderAll(); };
  $('btn-backup').onclick = backup;
  $('file-restore').onchange = (e) => { restore(e.target.files[0]); e.target.value = ''; };
  $('btn-clear-log').onclick = () => { $('log').innerHTML = ''; };
  $('rate').onchange = (e) => { state.draft.rate = Number(e.target.value); renderSavebar(); };
  $('led-mode').onchange = (e) => { state.draft.led.mode = e.target.value; renderLed(); renderSavebar(); };
  $('led-color').oninput = (e) => { state.draft.led.color = hexToRgb(e.target.value); renderSavebar(); };
  $('led-bright').oninput = (e) => { state.draft.led.bright = Number(e.target.value); renderSavebar(); };

  window.addEventListener('beforeunload', (e) => { if (changes().length) e.preventDefault(); });

  if (!('hid' in navigator)) {
    $('no-webhid').classList.remove('hidden');
    $('btn-connect').disabled = true;
    return;
  }
  navigator.hid.addEventListener('disconnect', (e) => {
    if (state.link && e.device === state.link.device) { disconnect(); toast('Mouse disconnected.', true); }
  });
  navigator.hid.addEventListener('connect', async () => {
    if (!state.link) { const d = await findConfigDevice(); if (d) connect(d); }
  });
  document.addEventListener('visibilitychange', () => { if (!document.hidden) poll(); });

  // Reconnect automatically to a mouse the browser already has permission for.
  findConfigDevice().then((d) => d && connect(d));
}

init();
