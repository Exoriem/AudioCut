'use strict';
const fs = require('fs');

// Writes 32-bit float WAV as the samples come in. Over 4 GB the file becomes RF64.
// With live = true the header is correct after every write, so the file is usable even after a crash.
const HEAD = 80;
class WavWriter {
  constructor(file, rate, channels, live = false) {
    Object.assign(this, { file, rate, channels, live, bytes: 0, fd: -1, closed: null });
    this.fd = fs.openSync(file, 'w');
    this.last = this.ready = this.put(this.header(), 0);
  }
  header() {
    const h = Buffer.alloc(HEAD), n = this.bytes, big = n + HEAD > 0xffffffff;
    h.write(big ? 'RF64' : 'RIFF', 0); h.writeUInt32LE(big ? 0xffffffff : n + HEAD - 8, 4); h.write('WAVE', 8);
    h.write(big ? 'ds64' : 'JUNK', 12); h.writeUInt32LE(28, 16);
    if (big) { h.writeBigUInt64LE(BigInt(n + HEAD - 8), 20); h.writeBigUInt64LE(BigInt(n), 28); h.writeBigUInt64LE(BigInt(n / (this.channels * 4)), 36); }
    h.write('fmt ', 48); h.writeUInt32LE(16, 52);
    h.writeUInt16LE(3, 56); h.writeUInt16LE(this.channels, 58); h.writeUInt32LE(this.rate, 60);
    h.writeUInt32LE(this.rate * this.channels * 4, 64); h.writeUInt16LE(this.channels * 4, 68); h.writeUInt16LE(32, 70);
    h.write('data', 72); h.writeUInt32LE(big ? 0xffffffff : n, 76);
    return h;
  }
  async put(buf, pos) {
    for (let done = 0; done < buf.length;) {
      done += await new Promise((res, rej) => fs.write(this.fd, buf, done, buf.length - done, pos + done, (e, n) => (e ? rej(e) : res(n))));
    }
  }
  write(bytes) {
    this.last = this.last.then(async () => {
      await this.put(bytes, HEAD + this.bytes);
      this.bytes += bytes.length;
      if (this.live) await this.put(this.header(), 0);
    });
    return this.last;
  }
  close() {
    return (this.closed ??= (async () => {
      try { await this.last; await this.put(this.header(), 0); } finally { fs.closeSync(this.fd); }
    })());
  }
}
module.exports = WavWriter;
