// RELAY_COMMIT is set only at deploy time (`wrangler deploy --var RELAY_COMMIT:<sha>`), so `wrangler
// types` does not see it; /health answers "unknown" without it. The NOTE_ secrets are typed from
// wrangler.jsonc's `secrets.required` (README.md "The note secrets").
interface Env {
  RELAY_COMMIT?: string;
  /** Tests only (src/majors.ts servedOf): narrows the served request majors, such as "1,3". */
  SERVED_MAJORS?: string;
  /** Bound in wrangler.jsonc (chessfax, chessfax_staging); optional so the Worker runs without it. */
  ANALYTICS?: AnalyticsEngineDataset;
}

declare namespace Cloudflare {
  interface Env {
    ANALYTICS?: AnalyticsEngineDataset;
    SERVED_MAJORS?: string;
  }
}
