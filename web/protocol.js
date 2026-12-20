'use strict';
/*
 * Redragon M913 (Impact Elite) vendor protocol.
 *
 * Redragon does not publish this protocol. Everything here comes from the
 * community reverse-engineering in dokutan/mouse_m908 (GPL-3.0), which lists
 * the M913 as "partially supported". Treat lighting and polling-rate writes
 * as experimental.
 *
 * Packet: 17 bytes, sent as HID feature report 0x08
 *   [0]    report id 0x08
 *   [1]    command (0x07 write memory, 0x08 read memory, 0x04 battery ...)
 *   [3..4] memory address, big endian
 *   [5]    data length (max 10)
 *   [6..15] data
 *   [16]   checksum = 0x55 - sum(bytes 0..15)
 * Every record stored in memory also ends with the same kind of checksum byte.
 */
const M913 = (() => {
  const VENDOR_ID = 0x25a7;
  const PRODUCTS = { 0xfa07: '2.4 GHz receiver', 0xfa08: 'USB cable' };
  const REPORT_ID = 0x08;
  const CMD = { STATUS: 0x03, BATTERY: 0x04, WRITE: 0x07, READ: 0x08, COMMIT: 0x09 };

  const checksum = (bytes) => {
    let s = 0;
    for (const b of bytes) s += b;
    return (0x55 - s) & 0xff;
  };
  /** A memory record: the values followed by their checksum byte. */
  const rec = (...vals) => [...vals, checksum(vals)];

  function buildPacket(cmd, addr = 0, len = 0, payload = []) {
    if (payload.length > 10) throw new Error('Payload longer than 10 bytes');
    const p = new Uint8Array(17);
    p[0] = REPORT_ID;
    p[1] = cmd;
    p[3] = (addr >> 8) & 0xff;
    p[4] = addr & 0xff;
    p[5] = len;
    p.set(payload, 6);
    p[16] = checksum(p.subarray(0, 16));
    return p;
  }

  // ---- memory map -------------------------------------------------------
  const ADDR = {
    REPORT_RATE: 0x0000, // [code, ck]
    DPI_COUNT: 0x0002, // [number of enabled levels 1..5, ck]
    ACTIVE_DPI: 0x0004, // [index 0..4, ...]  (read only here)
    DPI_VALUES: 0x000c, // 5 x [code, code, 0, ck]
    DPI_COLORS: 0x002c, // 5 x [r, g, b, ck]
    LED: 0x0054, // [r,g,b,ck] [mode,ck] [brightness/speed,ck]
    LED_EFFECT: 0x005c, // [effect, ck]
    BUTTONS: 0x0060, // 16 x [a, b, c, ck]
    KEY_BLOBS: 0x0100, // 16 x 0x20 bytes, keyboard-key action per button
    MACROS: 0x0300, // macro slots, MACRO_SIZE bytes each
  };
  const MACRO_SIZE = 0x180;
  const MACRO_EVENTS_AT = 0x1f; // [count] then 5-byte events, then checksum
  const macroAddr = (slot) => ADDR.MACROS + slot * MACRO_SIZE;

  const REPORT_RATES = { 0x01: 1000, 0x02: 500, 0x04: 250, 0x08: 125 };

  // DPI code bytes for 100..16000 in steps of 100 (index 0 = 100 DPI).
  const DPI_CODES = (
    '00 02 03 04 05 06 07 09 0a 0b 0c 0d 0e 10 11 12 13 14 16 17 18 19 1a 1b 1d 1e 1f 20 21 23 ' +
    '25 26 27 28 29 2a 2c 2d 2e 2f 30 32 33 34 35 36 38 39 3a 3b 3c 3e 3f 40 41 42 44 45 46 47 ' +
    '49 4a 4b 4c 4d 4f 50 51 52 53 55 56 57 58 59 5b 5c 5d 5e 5f 61 62 63 64 65 67 68 69 6a 6b ' +
    '6d 6e 6f 70 71 73 74 75 76 77 79 7a 7b 7c 7d 7f 80 81 82 83 85 86 87 88 89 8b 8c 8d 8e 8f ' +
    '91 92 93 94 95 97 98 99 9a 9b 9d 9e 9f a0 a1 a3 a4 a5 a6 a7 a8 aa ab ac ad ae b0 b1 b2 b3 ' +
    'b4 b5 b6 b7 b8 b9 ba bb bc bd'
  ).split(' ').map((h) => parseInt(h, 16));
  const DPI_VALUES = DPI_CODES.map((_, i) => (i + 1) * 100);
  const dpiToCode = (dpi) => DPI_CODES[Math.round(dpi / 100) - 1];
  const codeToDpi = (code) => {
    const i = DPI_CODES.indexOf(code);
    return i < 0 ? null : DPI_VALUES[i];
  };

  // ---- buttons ----------------------------------------------------------
  // Index = position in the 16-entry button table.
  const BUTTONS = [
    { idx: 0, id: 'side1', label: '1' }, { idx: 1, id: 'side2', label: '2' },
    { idx: 2, id: 'side3', label: '3' }, { idx: 3, id: 'side4', label: '4' },
    { idx: 4, id: 'side5', label: '5' }, { idx: 5, id: 'side6', label: '6' },
    { idx: 6, id: 'right', label: 'Right click' }, { idx: 7, id: 'left', label: 'Left click' },
    { idx: 8, id: 'side7', label: '7' }, { idx: 9, id: 'side8', label: '8' },
    { idx: 10, id: 'middle', label: 'Wheel click' }, { idx: 11, id: 'fire', label: 'Fire key' },
    { idx: 12, id: 'side9', label: '9' }, { idx: 13, id: 'side10', label: '10' },
    { idx: 14, id: 'side11', label: '11' }, { idx: 15, id: 'side12', label: '12' },
  ];

  // 4-byte action codes (last byte is the record checksum).
  const ACTIONS = [
    { id: 'left', name: 'Left click', bytes: [0x01, 0x01, 0x00, 0x53] },
    { id: 'right', name: 'Right click', bytes: [0x01, 0x02, 0x00, 0x52] },
    { id: 'middle', name: 'Middle click', bytes: [0x01, 0x04, 0x00, 0x50] },
    { id: 'back', name: 'Back (Mouse 4)', bytes: [0x01, 0x08, 0x00, 0x4c] },
    { id: 'forward', name: 'Forward (Mouse 5)', bytes: [0x01, 0x10, 0x00, 0x44] },
    { id: 'dpi_up', name: 'DPI +', bytes: [0x02, 0x02, 0x00, 0x51] },
    { id: 'dpi_down', name: 'DPI −', bytes: [0x02, 0x03, 0x00, 0x50] },
    { id: 'dpi_cycle', name: 'DPI cycle', bytes: [0x02, 0x01, 0x00, 0x52] },
    { id: 'fire', name: 'Fire (rapid click)', bytes: [0x04, 0x14, 0x03, 0x3a] },
    { id: 'rate_cycle', name: 'Polling rate cycle', bytes: [0x07, 0x00, 0x00, 0x4e] },
    { id: 'led_toggle', name: 'Lighting toggle', bytes: [0x08, 0x00, 0x00, 0x4d] },
    { id: 'profile', name: 'Profile switch', bytes: [0x09, 0x00, 0x00, 0x4c] },
    { id: 'key', name: 'Keyboard key…', bytes: [0x05, 0x00, 0x00, 0x50] },
    // [0x06, slot, mode, ck]. Only offered for buttons that already have a macro.
    { id: 'macro', name: 'Macro (keep current)', bytes: [0x06, 0x00, 0x01, 0x4e] },
    { id: 'none', name: 'Disabled', bytes: [0x00, 0x00, 0x00, 0x55] },
  ];
  const actionFromBytes = (b) => {
    if (b[0] === 0x04) return ACTIONS.find((a) => a.id === 'fire'); // fire carries parameters
    if (b[0] === 0x06) return ACTIONS.find((a) => a.id === 'macro'); // byte 1 = macro slot
    return ACTIONS.find((a) => a.bytes.every((v, i) => v === b[i])) || null;
  };

  // HID keyboard usage codes.
  const KEY_GROUPS = [
    ['Letters', 'abcdefghijklmnopqrstuvwxyz'.split('').map((c, i) => [c.toUpperCase(), 0x04 + i])],
    ['Numbers', ['1', '2', '3', '4', '5', '6', '7', '8', '9', '0'].map((c, i) => [c, 0x1e + i])],
    ['Function', [...Array(12)].map((_, i) => [`F${i + 1}`, 0x3a + i])
      .concat([...Array(12)].map((_, i) => [`F${i + 13}`, 0x68 + i]))],
    ['Editing', [['Enter', 0x28], ['Esc', 0x29], ['Backspace', 0x2a], ['Tab', 0x2b], ['Space', 0x2c],
      ['-', 0x2d], ['=', 0x2e], ['[', 0x2f], [']', 0x30], ['\\', 0x31], [';', 0x33], ["'", 0x34],
      ['`', 0x35], [',', 0x36], ['.', 0x37], ['/', 0x38], ['Caps Lock', 0x39]]],
    ['Navigation', [['Print Screen', 0x46], ['Scroll Lock', 0x47], ['Pause', 0x48], ['Insert', 0x49],
      ['Home', 0x4a], ['Page Up', 0x4b], ['Delete', 0x4c], ['End', 0x4d], ['Page Down', 0x4e],
      ['Right', 0x4f], ['Left', 0x50], ['Down', 0x51], ['Up', 0x52], ['Menu', 0x65]]],
    ['Numpad', [['Num Lock', 0x53], ['Num /', 0x54], ['Num *', 0x55], ['Num -', 0x56], ['Num +', 0x57],
      ['Num Enter', 0x58], ...[...Array(9)].map((_, i) => [`Num ${i + 1}`, 0x59 + i]), ['Num 0', 0x62],
      ['Num .', 0x63]]],
    ['Modifiers', [['Left Ctrl', 0xe0], ['Left Shift', 0xe1], ['Left Alt', 0xe2], ['Left Win', 0xe3],
      ['Right Ctrl', 0xe4], ['Right Shift', 0xe5], ['Right Alt', 0xe6], ['Right Win', 0xe7]]],
  ];
  const KEY_NAMES = new Map(KEY_GROUPS.flatMap(([, keys]) => keys.map(([n, c]) => [c, n])));
  const MODIFIERS = [['None', 0], ['Ctrl', 0xe0], ['Shift', 0xe1], ['Alt', 0xe2], ['Win', 0xe3],
    ['Ctrl + Shift', [0xe0, 0xe1]], ['Ctrl + Alt', [0xe0, 0xe2]], ['Shift + Alt', [0xe1, 0xe2]]];

  /**
   * Keyboard-key action blob: [eventCount] then 3-byte events [type, key, 0]
   * (0x81 = press, 0x41 = release), then a checksum byte.
   * A plain key matches the reverse-engineered format exactly. Modifier
   * combos use the same event format with more events (experimental).
   */
  function buildKeyBlob(key, mods = []) {
    const ev = [];
    for (const m of mods) ev.push(0x81, m, 0x00);
    ev.push(0x81, key, 0x00, 0x41, key, 0x00);
    for (const m of [...mods].reverse()) ev.push(0x41, m, 0x00);
    return rec(ev.length / 3, ...ev);
  }
  function parseKeyBlob(bytes) {
    const n = bytes[0];
    if (!n || n > 6 || bytes.length < 1 + n * 3) return null;
    const presses = [];
    for (let i = 0; i < n; i++) {
      const [t, k] = [bytes[1 + i * 3], bytes[2 + i * 3]];
      if (t === 0x81) presses.push(k);
    }
    if (!presses.length) return null;
    return { key: presses[presses.length - 1], mods: presses.slice(0, -1) };
  }

  /**
   * Macro slot (as written by Redragon's software):
   *   [0]      name length in bytes, [1..] name in UTF-16LE (up to 30 bytes)
   *   [0x1f]   event count
   *   [0x20..] events of 5 bytes: [type, code, ?, delay hi, delay lo]
   *            type 0x81 = key down, 0x41 = key up
   *   then a checksum byte over count + events.
   */
  function parseMacro(bytes) {
    const nameLen = Math.min(bytes[0], 30);
    let name = '';
    for (let i = 0; i + 1 < nameLen; i += 2) name += String.fromCharCode(bytes[1 + i] | (bytes[2 + i] << 8));
    const count = bytes[MACRO_EVENTS_AT];
    if (count === 0xff) return { name, events: [], empty: true };
    const events = [];
    for (let i = 0; i < count; i++) {
      const o = MACRO_EVENTS_AT + 1 + i * 5;
      if (o + 5 > bytes.length) break;
      events.push({ type: bytes[o], code: bytes[o + 1], delay: (bytes[o + 3] << 8) | bytes[o + 4] });
    }
    return { name, events };
  }
  /** Bytes in a macro slot that are actually used (header + events + checksum). */
  const macroUsedLength = (count) => MACRO_EVENTS_AT + 1 + count * 5 + 1;

  // ---- lighting (experimental) --------------------------------------------
  const LED_MODES = [
    { id: 'off', name: 'Off' },
    { id: 'static', name: 'Static colour' },
    { id: 'breathing', name: 'Breathing' },
    { id: 'rainbow', name: 'Rainbow' },
  ];

  return {
    VENDOR_ID, PRODUCTS, REPORT_ID, CMD, ADDR, REPORT_RATES,
    DPI_CODES, DPI_VALUES, dpiToCode, codeToDpi,
    BUTTONS, ACTIONS, actionFromBytes, KEY_GROUPS, KEY_NAMES, MODIFIERS,
    buildKeyBlob, parseKeyBlob, LED_MODES,
    MACRO_SIZE, MACRO_EVENTS_AT, macroAddr, parseMacro, macroUsedLength,
    checksum, rec, buildPacket,
  };
})();
