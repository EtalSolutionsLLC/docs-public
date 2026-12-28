// Default passkey names: the passkey's provider, from its AAGUID (the authenticator's model ID,
// reported at registration), so a list of passkeys reads "Google Password Manager",
// "Apple Passwords", "YubiKey 5 Series with NFC" rather than "Passkey 1, 2, 3". People can rename
// them. The provider list is a frozen snapshot (passkey-providers.json, with its source): the
// community list it comes from is deprecated, and FIDO's Metadata Service is the long-term source.
import { readFileSync } from 'node:fs';

const { providers } = JSON.parse(readFileSync(new URL('./passkey-providers.json', import.meta.url), 'utf8'));
const NAME_MAX = 64;
const UNKNOWN = '00000000-0000-0000-0000-000000000000';

// The name a new passkey gets. Unknown providers: a hardware key if it travels over USB, NFC or
// Bluetooth, otherwise just "Passkey".
export function providerName(aaguid, transports = []) {
  const id = String(aaguid || '').toLowerCase();
  if (id && id !== UNKNOWN && providers[id]) return providers[id];
  return transports.some(item => ['usb', 'nfc', 'ble', 'smart-card'].includes(item)) ? 'Security key' : 'Passkey';
}

// A name someone typed: spaces collapsed, no control characters, 1 to 64 characters.
export function passkeyName(value) {
  const name = String(value ?? '').replace(/\s+/g, ' ').replace(/[\u0000-\u001f\u007f]/g, '').trim();
  if (!name || [...name].length > NAME_MAX) return null;
  return name;
}
