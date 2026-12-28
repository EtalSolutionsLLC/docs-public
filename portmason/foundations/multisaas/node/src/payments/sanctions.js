// Where the buyer is, from Cloudflare's headers.

// The buyer's location from Cloudflare's headers: CF-IPCountry always, CF-Region-Code when the zone's
// "visitor location headers" transform is on. A hint only: screening uses the billing details the payment page collects.
export function buyerLocation(headers = {}) {
  const header = name => String(headers[name] ?? headers[name.toLowerCase()] ?? '').trim();
  const country = header('cf-ipcountry').toUpperCase();
  return { country: /^[A-Z]{2}$/.test(country) ? country : '', region: header('cf-region-code') };
}
