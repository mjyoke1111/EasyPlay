import * as crypto from 'node:crypto';

/** OpenSSL EVP_BytesToKey + AES encrypt/decrypt helpers for the Nuvio plugin worker. */

function evpBytesToKey(pass: Buffer, salt: Buffer, keyLen: number, ivLen: number): { key: Buffer; iv: Buffer } {
  const chunks: Buffer[] = [];
  let prev: Buffer = Buffer.alloc(0);
  let total = 0;
  while (total < keyLen + ivLen) {
    prev = crypto.createHash('md5').update(Buffer.concat([prev, pass, salt])).digest();
    chunks.push(prev);
    total += prev.length;
  }
  const all = Buffer.concat(chunks);
  return { key: all.subarray(0, keyLen), iv: all.subarray(keyLen, keyLen + ivLen) };
}

function resolveAesAlgo(keyLen: number, modeName: string): string {
  const bits = keyLen <= 16 ? 128 : keyLen <= 24 ? 192 : 256;
  const m = modeName.toLowerCase();
  return m === 'ecb' || m === 'cfb' || m === 'ofb' || m === 'ctr' ? `aes-${bits}-${m}` : `aes-${bits}-cbc`;
}

export function aesEncrypt(
  plain: Buffer,
  keyOrPass: { isStr: boolean; val: string },
  cfg: { ivB64?: string; mode?: string; padding?: string }
): { str: string; ctB64: string } {
  const modeName = typeof cfg.mode === 'string' ? cfg.mode : 'cbc';
  if (keyOrPass.isStr) {
    const salt = crypto.randomBytes(8);
    const { key, iv } = evpBytesToKey(Buffer.from(keyOrPass.val, 'utf8'), salt, 32, 16);
    const cipher = crypto.createCipheriv('aes-256-cbc', key, iv);
    const ct = Buffer.concat([cipher.update(plain), cipher.final()]);
    return {
      str: Buffer.concat([Buffer.from('Salted__'), salt, ct]).toString('base64'),
      ctB64: ct.toString('base64')
    };
  }
  const keyBuf = Buffer.from(keyOrPass.val, 'base64');
  const algo = resolveAesAlgo(keyBuf.length, modeName);
  const ivBuf = modeName === 'ecb' ? null : (cfg.ivB64 ? Buffer.from(cfg.ivB64, 'base64') : Buffer.alloc(16));
  const cipher = crypto.createCipheriv(algo, keyBuf, ivBuf);
  if (cfg.padding === 'none') cipher.setAutoPadding(false);
  const ct = Buffer.concat([cipher.update(plain), cipher.final()]);
  const ctB64 = ct.toString('base64');
  return { str: ctB64, ctB64 };
}

export function aesDecrypt(
  inputB64: string,
  keyOrPass: { isStr: boolean; val: string },
  cfg: { ivB64?: string; mode?: string; padding?: string }
): Buffer {
  const rawBuf = Buffer.from(inputB64, 'base64');
  const modeName = typeof cfg.mode === 'string' ? cfg.mode : 'cbc';
  if (keyOrPass.isStr && rawBuf.length > 16 && rawBuf.subarray(0, 8).toString('utf8') === 'Salted__') {
    const { key, iv } = evpBytesToKey(Buffer.from(keyOrPass.val, 'utf8'), rawBuf.subarray(8, 16), 32, 16);
    const decipher = crypto.createDecipheriv('aes-256-cbc', key, iv);
    return Buffer.concat([decipher.update(rawBuf.subarray(16)), decipher.final()]);
  }
  const keyBuf = keyOrPass.isStr ? Buffer.from(keyOrPass.val, 'utf8') : Buffer.from(keyOrPass.val, 'base64');
  const algo = resolveAesAlgo(keyBuf.length, modeName);
  const ivBuf = modeName === 'ecb' ? null : (cfg.ivB64 ? Buffer.from(cfg.ivB64, 'base64') : Buffer.alloc(16));
  const decipher = crypto.createDecipheriv(algo, keyBuf, ivBuf);
  if (cfg.padding === 'none' || cfg.padding === 'zero') decipher.setAutoPadding(false);
  let out = Buffer.concat([decipher.update(rawBuf), decipher.final()]);
  if (cfg.padding === 'zero') {
    let end = out.length;
    while (end > 0 && out[end - 1] === 0) end--;
    out = out.subarray(0, end);
  }
  return out;
}
