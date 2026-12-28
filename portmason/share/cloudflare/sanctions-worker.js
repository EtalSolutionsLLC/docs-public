// Refuses visitors in comprehensively sanctioned places before any request reaches an app, on every
// hostname of the zones it is routed on (pm-deploy-sanctions-worker-cloudflare). Cloudflare's
// firewall rules can only match countries on plans below Business; a Worker sees the visitor's region
// too (request.cf.regionCode) on every plan, so the occupied regions (UA-43 Crimea, UA-40 Sevastopol,
// UA-14 Donetsk, UA-09 Luhansk) are refused here as well as the countries.
//
// The lists come from the deploy, out of public.sanctions_regions (codes without a dash are countries,
// codes with one are regions):
//   SANCTIONED_COUNTRIES   e.g. "CU,IR,KP,SY"
//   SANCTIONED_REGIONS     e.g. "UA-43,UA-40,UA-14,UA-09"
//
// It fails closed: with no list configured, or if checking a request throws, the request is refused.

const codes = value => new Set(String(value ?? '').split(',').map(code => code.trim().toUpperCase()).filter(Boolean));

// Whether a request's location (request.cf) is in a sanctioned country or region.
export function sanctioned(cf, env) {
  const countries = codes(env?.SANCTIONED_COUNTRIES);
  const regions = codes(env?.SANCTIONED_REGIONS);
  if (!countries.size && !regions.size) return true;
  const country = String(cf?.country ?? '').toUpperCase();
  const region = String(cf?.regionCode ?? '').toUpperCase();
  if (countries.has(country)) return true;
  return Boolean(country && region && regions.has(`${country}-${region}`));
}

export function refusal() {
  return new Response('This site is not available in your location.\n', {
    status: 451,
    headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' },
  });
}

export default {
  async fetch(request, env) {
    let blocked;
    try {
      blocked = sanctioned(request.cf, env);
    } catch {
      blocked = true;
    }
    return blocked ? refusal() : fetch(request);
  },
};
