
function escapeAttribute(value) {
  return String(value).replace(/[&<>"']/g, character => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;',
    '"': '&quot;', "'": '&#39;'
  })[character]);
}

export function normalizeBranding(input = {}) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new Error('Branding must be an object');
  }
  const result = {};
  for (const key of [
    'logoUrl', 'faviconSvgUrl', 'faviconIcoUrl',
    'appleTouchIconUrl', 'manifestUrl'
  ]) {
    const value = input[key];
    if (value === undefined || value === '') continue;
    if (
      typeof value !== 'string' || value.length > 1024 ||
      !value.startsWith('/') || value.startsWith('//') ||
      /[\u0000-\u0020\u007f\\]/.test(value)
    ) {
      throw new Error(`Invalid local branding asset: ${key}`);
    }
    const parsed = new URL(value, 'https://branding.invalid');
    if (parsed.origin !== 'https://branding.invalid' || parsed.hash) {
      throw new Error(`Invalid local branding asset: ${key}`);
    }
    result[key] = parsed.pathname + parsed.search;
  }

  for (const key of ['logoWidth', 'logoHeight']) {
    if (input[key] === undefined) continue;
    if (!Number.isInteger(input[key]) || input[key] < 1 || input[key] > 4096) {
      throw new Error(`Invalid branding dimension: ${key}`);
    }
    result[key] = input[key];
  }

  if (input.themeColor !== undefined) {
    if (!/^#[0-9a-f]{6}$/i.test(input.themeColor)) {
      throw new Error('Invalid branding theme color');
    }
    result.themeColor = input.themeColor;
  }
  return Object.freeze(result);
}

export function renderAccountDocument(template, branding) {
  const marker = '<!-- PM:PRODUCT-HEAD -->';
  if (template.split(marker).length !== 2) {
    throw new Error('Account document branding marker is missing or duplicated');
  }
  const tags = [];
  const link = (key, attributes) => {
    if (branding[key]) {
      tags.push(`<link ${attributes} href="${escapeAttribute(branding[key])}">`);
    }
  };
  link('faviconIcoUrl', 'rel="icon" type="image/x-icon"');
  link('faviconSvgUrl', 'rel="icon" type="image/svg+xml" sizes="any"');
  link('appleTouchIconUrl', 'rel="apple-touch-icon" sizes="180x180"');
  link('manifestUrl', 'rel="manifest"');
  if (branding.themeColor) {
    tags.push(`<meta name="theme-color" content="${escapeAttribute(branding.themeColor)}">`);
  }
  return template.replace(marker, tags.join('\n  '));
}
