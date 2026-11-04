// The website's security policy, one place: the meta tag in index.html, site-dist/_headers for a static host, and the
// preview server. Scripts, styles, workers and connections: this site only. 'wasm-unsafe-eval' lets the page compile
// WebAssembly (pdf.js decoders, Tesseract) and allows no JavaScript eval. manifest-src: the app manifest, from this site.
export const CSP = [
  "default-src 'none'", "script-src 'self' 'wasm-unsafe-eval'", "worker-src 'self'", "style-src 'self'",
  "img-src 'self' blob:", "font-src 'self'", "connect-src 'self'", "manifest-src 'self'", "base-uri 'none'", "form-action 'none'",
  "frame-ancestors 'none'",
].join('; ');

export const HEADERS: Record<string, string> = {
  'content-security-policy': CSP,
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
  'cross-origin-opener-policy': 'same-origin',
  'permissions-policy': 'camera=(), microphone=(), geolocation=(), interest-cohort=()',
};
