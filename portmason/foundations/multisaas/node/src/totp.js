import crypto from 'node:crypto';

const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
export const digest = value => crypto.createHash('sha256').update(String(value)).digest('hex');
export const accountRevision = user => digest(`${user.password_hash}:${user.auth_revision}`);

export function base32(bytes) {
  let bits = 0, value = 0, output = '';
  for (const byte of bytes) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) { output += alphabet[(value >>> (bits - 5)) & 31]; bits -= 5; }
  }
  if (bits) output += alphabet[(value << (5 - bits)) & 31];
  return output;
}

export function totpAt(secret, step, digits = 6, algorithm = 'sha1') {
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(step));
  const mac = crypto.createHmac(algorithm, secret).update(counter).digest();
  const offset = mac[mac.length - 1] & 15;
  return String((mac.readUInt32BE(offset) & 0x7fffffff) % 10 ** digits).padStart(digits, '0');
}

export function verifyTotp(secret, code, lastStep = -1, now = Date.now()) {
  if (typeof code !== 'string' || !/^\d{6}$/.test(code)) return null;
  const step = Math.floor(now / 30000);
  let matched = null;
  for (const candidate of [step - 1, step, step + 1]) {
    if (candidate < 0) continue;
    if (crypto.timingSafeEqual(Buffer.from(totpAt(secret, candidate)), Buffer.from(code)) &&
        candidate > Number(lastStep)) matched = candidate;
  }
  return matched;
}

function encryptionKey(raw) {
  if (typeof raw !== 'string' || !/^[a-f0-9]{64}$/i.test(raw)) {
    throw new Error('AUTHENTICATOR_ENCRYPTION_KEY must contain 32 bytes encoded as hexadecimal');
  }
  return Buffer.from(raw, 'hex');
}

export function sealSecret(secret, rawKey, binding) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', encryptionKey(rawKey), iv);
  cipher.setAAD(Buffer.from(binding));
  const ciphertext = Buffer.concat([cipher.update(secret), cipher.final()]);
  return [iv, cipher.getAuthTag(), ciphertext].map(value => value.toString('base64url')).join('.');
}

export function openSecret(sealed, rawKey, binding) {
  const parts = String(sealed).split('.');
  if (parts.length !== 3) throw new Error('Invalid encrypted authenticator');
  const [iv, tag, ciphertext] = parts.map(value => Buffer.from(value, 'base64url'));
  const decipher = crypto.createDecipheriv('aes-256-gcm', encryptionKey(rawKey), iv);
  decipher.setAAD(Buffer.from(binding));
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
}

export function recoveryCodes() {
  return Array.from({ length: 10 }, () => crypto.randomBytes(16).toString('hex')
    .match(/.{1,8}/g).join('-'));
}

export function recoveryDigest(userId, code) {
  return digest(`${userId}:${String(code || '').trim().replaceAll('-', '').toLowerCase()}`);
}
