/**
 * 极简 MD5 实现（RFC 1321），用于 B 站 WBI 签名。
 * 不依赖任何第三方库，可在 Service Worker / Offscreen / 普通页面中运行。
 */

const SHIFT = [
  7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22,
  5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20,
  4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23,
  6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21,
];

const TABLE = (() => {
  const t = new Uint32Array(64);
  for (let i = 0; i < 64; i += 1) {
    t[i] = (Math.abs(Math.sin(i + 1)) * 4294967296) >>> 0;
  }
  return t;
})();

function toUtf8Bytes(input) {
  if (typeof input !== 'string') return input;
  return new TextEncoder().encode(input);
}

/**
 * @param {string|Uint8Array} input
 * @returns {string} 32 位小写十六进制摘要
 */
export function md5(input) {
  const bytes = toUtf8Bytes(input);
  const byteLen = bytes.length;
  const bitLen = byteLen * 8;

  // 补位：0x80 + 0x00... 直到长度 ≡ 56 (mod 64)，末尾 8 字节写入位长
  const totalLen = (((byteLen + 8) >>> 6) + 1) * 64;
  const buf = new Uint8Array(totalLen);
  buf.set(bytes);
  buf[byteLen] = 0x80;

  const view = new DataView(buf.buffer);
  view.setUint32(totalLen - 8, bitLen >>> 0, true);
  view.setUint32(totalLen - 4, Math.floor(bitLen / 4294967296) >>> 0, true);

  let a0 = 0x67452301;
  let b0 = 0xefcdab89;
  let c0 = 0x98badcfe;
  let d0 = 0x10325476;

  const m = new Uint32Array(16);

  for (let offset = 0; offset < totalLen; offset += 64) {
    for (let i = 0; i < 16; i += 1) {
      m[i] = view.getUint32(offset + i * 4, true);
    }

    let a = a0;
    let b = b0;
    let c = c0;
    let d = d0;

    for (let i = 0; i < 64; i += 1) {
      let f;
      let g;
      if (i < 16) {
        f = (b & c) | (~b & d);
        g = i;
      } else if (i < 32) {
        f = (d & b) | (~d & c);
        g = (5 * i + 1) & 15;
      } else if (i < 48) {
        f = b ^ c ^ d;
        g = (3 * i + 5) & 15;
      } else {
        f = c ^ (b | ~d);
        g = (7 * i) & 15;
      }

      f = (f + a + TABLE[i] + m[g]) >>> 0;
      a = d;
      d = c;
      c = b;
      b = (b + (((f << SHIFT[i]) | (f >>> (32 - SHIFT[i]))) >>> 0)) >>> 0;
    }

    a0 = (a0 + a) >>> 0;
    b0 = (b0 + b) >>> 0;
    c0 = (c0 + c) >>> 0;
    d0 = (d0 + d) >>> 0;
  }

  const out = new Uint8Array(16);
  const outView = new DataView(out.buffer);
  outView.setUint32(0, a0, true);
  outView.setUint32(4, b0, true);
  outView.setUint32(8, c0, true);
  outView.setUint32(12, d0, true);

  let hex = '';
  for (let i = 0; i < 16; i += 1) hex += out[i].toString(16).padStart(2, '0');
  return hex;
}

export default md5;
