// RELAY_COMMIT is set only at deploy time (`wrangler deploy --var RELAY_COMMIT:<sha>`), so `wrangler
// types` does not see it; /health answers "unknown" without it.
interface Env {
  RELAY_COMMIT?: string;
  /** Absent until Analytics Engine is enabled on the account and declared in wrangler.jsonc again. */
  ANALYTICS?: AnalyticsEngineDataset;
}

declare namespace Cloudflare {
  interface Env {
    ANALYTICS?: AnalyticsEngineDataset;
  }
}
