'use strict';
/*
 * WebHID transport for the M913. One request at a time: send a feature
 * report, then wait for the mouse's reply on the vendor input report.
 */
class MouseLink {
  constructor(device, log) {
    this.device = device;
    this.log = log;
    this.queue = Promise.resolve();
    this.waiter = null;
    this.vendorInputIds = new Set();
    this.featureLen = 16;
    this.sendMode = 'feature';
    this.onInput = this.onInput.bind(this);
  }

  static reportBytes(report) {
    let bits = 0;
    for (const item of report.items || []) bits += (item.reportSize || 0) * (item.reportCount || 0);
    return Math.ceil(bits / 8);
  }

  /** Every collection, including nested ones. */
  static allCollections(device) {
    const out = [];
    const walk = (cols) => {
      for (const c of cols || []) { out.push(c); walk(c.children); }
    };
    walk(device.collections);
    return out;
  }

  /** True if this HIDDevice exposes the M913 configuration report. */
  static isConfigInterface(device) {
    return MouseLink.allCollections(device).some((c) =>
      (c.featureReports || []).some((r) => r.reportId === M913.REPORT_ID) ||
      (c.outputReports || []).some((r) => r.reportId === M913.REPORT_ID));
  }

  describe() {
    return MouseLink.allCollections(this.device).map((c) => {
      const fmt = (list) => (list || []).map((r) => `#${r.reportId}(${MouseLink.reportBytes(r)}B)`).join(' ') || '-';
      return `usagePage 0x${c.usagePage.toString(16).padStart(4, '0')} usage 0x${c.usage.toString(16)}  ` +
        `in: ${fmt(c.inputReports)}  out: ${fmt(c.outputReports)}  feature: ${fmt(c.featureReports)}`;
    });
  }

  async open() {
    if (!this.device.opened) await this.device.open();
    for (const c of MouseLink.allCollections(this.device)) {
      const feat = (c.featureReports || []).find((r) => r.reportId === M913.REPORT_ID);
      const out = (c.outputReports || []).find((r) => r.reportId === M913.REPORT_ID);
      if (feat) { this.sendMode = 'feature'; this.featureLen = MouseLink.reportBytes(feat) || 16; }
      else if (out && this.sendMode !== 'feature') { this.sendMode = 'output'; this.featureLen = MouseLink.reportBytes(out) || 16; }
      if (c.usagePage >= 0xff00) for (const r of c.inputReports || []) this.vendorInputIds.add(r.reportId);
    }
    this.device.addEventListener('inputreport', this.onInput);
    this.log(`Opened ${this.device.productName || 'device'} — sending via ${this.sendMode} report 8 (${this.featureLen} bytes)`);
  }

  async close() {
    this.device.removeEventListener('inputreport', this.onInput);
    try { if (this.device.opened) await this.device.close(); } catch { /* already gone */ }
  }

  onInput(e) {
    if (this.vendorInputIds.size && !this.vendorInputIds.has(e.reportId)) return;
    const data = new Uint8Array(e.data.buffer, e.data.byteOffset, e.data.byteLength);
    // Rebuild the raw buffer (report id first) so byte offsets match the protocol notes.
    let full;
    if (e.reportId) { full = new Uint8Array(data.length + 1); full[0] = e.reportId; full.set(data, 1); }
    else full = Uint8Array.from(data);
    this.log('← ' + MouseLink.hex(full), 'rx');
    if (this.waiter) this.waiter(full);
  }

  static hex(bytes) {
    return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join(' ');
  }

  /** Queue a request; resolves with the 17-byte reply (or null if none arrived). */
  request(packet, { timeout = 1000, quiet = false } = {}) {
    const run = () => this._send(packet, timeout, quiet);
    const p = this.queue.then(run, run);
    this.queue = p.catch(() => {});
    return p;
  }

  async _send(packet, timeout, quiet) {
    const cmd = packet[1];
    let fallback = null;
    const reply = new Promise((resolve) => {
      const timer = setTimeout(() => { this.waiter = null; resolve(fallback); }, timeout);
      this.waiter = (full) => {
        if (full[1] === cmd) { clearTimeout(timer); this.waiter = null; resolve(full); }
        else fallback = full;
      };
    });
    const body = new Uint8Array(this.featureLen);
    body.set(packet.subarray(1, 1 + this.featureLen));
    if (!quiet) this.log('→ ' + MouseLink.hex(packet), 'tx');
    try {
      if (this.sendMode === 'feature') await this.device.sendFeatureReport(M913.REPORT_ID, body);
      else await this.device.sendReport(M913.REPORT_ID, body);
    } catch (err) {
      this.waiter = null;
      throw new Error(`Could not send to mouse: ${err.message}`);
    }
    const full = await reply;
    if (full && full[1] !== cmd) this.log(`Reply command byte 0x${full[1].toString(16)} did not match 0x${cmd.toString(16)}`, 'warn');
    return full;
  }

  // ---- higher level --------------------------------------------------------

  /** Read up to 10 bytes of onboard memory. */
  async read(addr, len = 10) {
    const r = await this.request(M913.buildPacket(M913.CMD.READ, addr, len));
    if (!r) throw new Error(`No reply reading 0x${addr.toString(16)}`);
    return Array.from(r.subarray(6, 6 + len));
  }

  /** Read any length, in 10-byte chunks. */
  async readRange(addr, len) {
    const out = [];
    for (let off = 0; off < len; off += 10) out.push(...await this.read(addr + off, Math.min(10, len - off)));
    return out;
  }

  /** Write bytes to onboard memory in chunks of up to 8 bytes. */
  async writeRange(addr, bytes) {
    for (let off = 0; off < bytes.length; off += 8) {
      const chunk = bytes.slice(off, off + 8);
      const r = await this.request(M913.buildPacket(M913.CMD.WRITE, addr + off, chunk.length, chunk));
      if (!r) throw new Error(`Mouse did not acknowledge write at 0x${(addr + off).toString(16)}`);
    }
  }

  async commit() {
    await this.request(M913.buildPacket(M913.CMD.COMMIT), { timeout: 600 });
  }

  /** Battery 0–100, or null if the mouse gave an unexpected value. */
  async battery() {
    const r = await this.request(M913.buildPacket(M913.CMD.BATTERY), { quiet: true });
    if (!r) throw new Error('No reply to battery query');
    // Reply data: [level 0..10, plugged-in flag]. The flag reads 01 with the cable in.
    const raw = r[6];
    const charging = r[5] >= 2 && r[7] === 0x01;
    return { raw, charging, percent: raw <= 10 ? raw * 10 : (raw <= 100 ? raw : null) };
  }
}
