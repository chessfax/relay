// RELAY_COMMIT is set only at deploy time (`wrangler deploy --var RELAY_COMMIT:<sha>`), so `wrangler
// types` does not see it; /health answers "unknown" without it.
interface Env {
  RELAY_COMMIT?: string;
  /** Bound in wrangler.jsonc (chess_relay, chess_relay_staging); optional so the Worker runs without it. */
  ANALYTICS?: AnalyticsEngineDataset;
}

declare namespace Cloudflare {
  interface Env {
    ANALYTICS?: AnalyticsEngineDataset;
  }
}
