import { describe, expect, it } from 'vitest';
import { totpAt, verifyTotp, sealSecret, openSecret, recoveryCodes, recoveryDigest } from '../src/totp.js';

describe('authenticator protocol', () => {
  it('matches the published RFC 6238 SHA-1 vectors, including dates beyond 2038', () => {
    const secret = Buffer.from('12345678901234567890');
    for (const [seconds, expected] of [
      [59,'94287082'], [1111111109,'07081804'], [1111111111,'14050471'],
      [1234567890,'89005924'], [2000000000,'69279037'], [20000000000,'65353130']
    ]) expect(totpAt(secret, Math.floor(seconds / 30), 8)).toBe(expected);
  });
  it('accepts one neighboring clock step and rejects a used code or a code outside the window', () => {
    const secret = Buffer.alloc(20, 7);
    const code = totpAt(secret, 100);
    expect(verifyTotp(secret, code, -1, 3000000)).toBe(100);
    expect(verifyTotp(secret, code, 100, 3000000)).toBeNull();
    expect(verifyTotp(secret, code, -1, 3030000)).toBe(100);
    expect(verifyTotp(secret, code, -1, 3060000)).toBeNull();
  });
  it('binds encrypted seeds to the account and stack', () => {
    const key = '31'.repeat(32), secret = Buffer.alloc(20, 3);
    const encrypted = sealSecret(secret, key, 'stack:user');
    expect(openSecret(encrypted, key, 'stack:user')).toEqual(secret);
    expect(() => openSecret(encrypted, key, 'other:user')).toThrow();
    expect(() => openSecret(encrypted, '32'.repeat(32), 'stack:user')).toThrow();
  });
  it('generates independent high-entropy recovery codes and account-bound hashes', () => {
    const codes = recoveryCodes();
    expect(new Set(codes).size).toBe(10);
    expect(codes.every(code => /^[0-9a-f]{8}(?:-[0-9a-f]{8}){3}$/.test(code))).toBe(true);
    expect(recoveryDigest('one', codes[0])).not.toBe(recoveryDigest('two', codes[0]));
  });
});
