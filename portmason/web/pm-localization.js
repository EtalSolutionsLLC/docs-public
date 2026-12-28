/* Portmason browser/server localization. Project adapters supply catalogs and cookie names. */
export function createLocale(definitions, cookieName) {
  const locales = Object.freeze(definitions.map(value => Object.freeze({ ...value })));
  const defaultLocale = locales[0].locale;
  const match = value => {
    const code = String(value || '').trim().replaceAll('_', '-').toLowerCase();
    return locales.find(item => item.locale.toLowerCase() === code)
      || locales.find(item => item.language === code.split('-')[0]);
  };
  const definition = value => match(value) || locales[0];
  function readCookie(header = globalThis.document?.cookie || '') {
    const entry = String(header).split(';').map(value => value.trim()).find(value => value.startsWith(`${cookieName}=`));
    try { return entry ? match(decodeURIComponent(entry.slice(cookieName.length + 1)))?.locale || '' : ''; }
    catch { return ''; }
  }
  function resolve({ cookieLocale = readCookie(), preferredLanguages = globalThis.navigator?.languages || [] } = {}) {
    const preferred = match(cookieLocale);
    if (preferred) return preferred.locale;
    for (const language of Array.isArray(preferredLanguages) ? preferredLanguages : [preferredLanguages]) {
      const found = match(language);
      if (found) return found.locale;
    }
    return defaultLocale;
  }
  function writeCookie(value) {
    const locale = definition(value).locale;
    document.cookie = `${cookieName}=${encodeURIComponent(locale)}; Path=/; Max-Age=31536000; SameSite=Lax${globalThis.location?.protocol === 'https:' ? '; Secure' : ''}`;
    return locale;
  }
  function requestLocale(headers = {}) {
    const preferences = String(headers['accept-language'] || '').split(',').map((entry, index) => {
      const [language, ...params] = entry.trim().split(';');
      const quality = params.map(item => item.trim()).find(item => item.startsWith('q='));
      return { language, q: quality ? Number(quality.slice(2)) : 1, index };
    }).filter(item => item.language && Number.isFinite(item.q) && item.q > 0 && item.q <= 1)
      .sort((a, b) => b.q - a.q || a.index - b.index).map(item => item.language);
    return resolve({ cookieLocale: readCookie(headers.cookie || ''), preferredLanguages: preferences });
  }
  return { locales, defaultLocale, definition, readCookie, writeCookie, resolve, requestLocale };
}

export function formatContent(value, variables = {}) {
  return String(value ?? '').replace(/\{\{[^{}]*\}\}|\{([A-Za-z0-9_]+)\}/g, (match, key) =>
    key && Object.prototype.hasOwnProperty.call(variables, key) ? String(variables[key] ?? '') : match);
}

export function createI18n(locale, { eventName = 'portmason:locale-changed', namespace = '' } = {}) {
  let active = locale.defaultLocale;
  let catalog = {};
  let fallback = {};
  let generation = 0;
  const lookup = (object, key) => key.split('.').reduce((value, segment) =>
    value && Object.prototype.hasOwnProperty.call(value, segment) ? value[segment] : undefined, object);
  const t = (key, variables) => {
    const path = namespace ? `${namespace}.${key}` : key;
    const value = lookup(catalog, path) ?? lookup(fallback, path);
    if (typeof value !== 'string' && typeof value !== 'number') throw new Error(`content_key_missing:${key}`);
    return formatContent(value, variables);
  };
  async function load(code) {
    const response = await fetch(`/locales/${encodeURIComponent(code)}.json`, {
      headers: { Accept: 'application/json' }, credentials: 'omit', cache: 'no-cache'
    });
    if (!response.ok) throw new Error(`catalog_load_failed:${code}`);
    const value = await response.json();
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(`catalog_invalid:${code}`);
    return value;
  }
  function localizeDocument(root = document) {
    if (root.documentElement) {
      root.documentElement.lang = active;
      root.documentElement.dir = locale.definition(active).direction;
      root.documentElement.dataset.locale = active;
    }
    for (const node of root.querySelectorAll('[data-i18n]')) node.textContent = t(node.dataset.i18n);
    for (const attribute of ['placeholder', 'aria-label', 'title', 'content']) {
      for (const node of root.querySelectorAll(`[data-i18n-${attribute}]`)) {
        node.setAttribute(attribute, t(node.getAttribute(`data-i18n-${attribute}`)));
      }
    }
  }
  async function initializeI18n() {
    const requested = locale.resolve();
    fallback = await load(locale.defaultLocale);
    try { catalog = requested === locale.defaultLocale ? fallback : await load(requested); active = requested; }
    catch { catalog = fallback; active = locale.defaultLocale; }
    localizeDocument();
    return active;
  }
  async function setLocale(value) {
    const sequence = ++generation;
    const requested = locale.definition(value).locale;
    const next = requested === locale.defaultLocale ? fallback : await load(requested);
    if (sequence !== generation) return active;
    catalog = next;
    active = requested;
    locale.writeCookie(active);
    localizeDocument();
    document.dispatchEvent(new CustomEvent(eventName, { detail: { locale: active, direction: locale.definition(active).direction } }));
    return active;
  }
  return { t, initializeI18n, setLocale, localizeDocument, currentLocale: () => active,
    localeOptions: () => locale.locales.map(item => ({ ...item })) };
}
