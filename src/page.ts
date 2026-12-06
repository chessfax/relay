// The public page's response headers: its whole policy, plus frame-ancestors, which a meta tag can't
// set, and HSTS. public/_headers gives the same four to every file the assets serve without the Worker; page()
// in index.ts sets them on a file that reaches the Worker. test/v2/page.test.ts parses _headers and
// checks it against this, so the two can't drift.

export const PAGE_CSP =
  "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

export const PAGE_HEADERS: Readonly<Record<string, string>> = {
  "Content-Security-Policy": PAGE_CSP,
  "X-Frame-Options": "DENY",
  "Referrer-Policy": "no-referrer",
  // One year; no includeSubDomains and no preload (chess-relay.yarosz.com also gets the yarosz.com
  // zone's own Cloudflare HSTS header, which does include subdomains; that is set in the dashboard). A browser that has
  // seen the page once asks for https from then on; plain HTTP to an API path still gets 426.
  "Strict-Transport-Security": "max-age=31536000",
};
