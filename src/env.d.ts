// RELAY_COMMIT is set only at deploy time (`wrangler deploy --var RELAY_COMMIT:<sha>`), so `wrangler
// types` does not see it; /health answers "unknown" without it. The NOTE_ values are Worker secrets
// (README.md "The note secrets"), which `wrangler types` does not see either.
interface Env {
  RELAY_COMMIT?: string;
  /** Tests only (src/majors.ts servedOf): narrows the served request majors, such as "1,3". */
  SERVED_MAJORS?: string;
  /** Bound in wrangler.jsonc (chessfax, chessfax_staging); optional so the Worker runs without it. */
  ANALYTICS?: AnalyticsEngineDataset;
  /** JSON: kid to the 32-byte Ed25519 seed of each note key, in unpadded base64url. */
  NOTE_SIGNING_KEYS?: string;
  /** JSON: kid to the last day ("YYYY-MM-DD") its notes are accepted, or null; the highest kid signs. */
  NOTE_ACCEPTED_KIDS?: string;
  /** 32 bytes in unpadded base64url: tokens and keyed hashes. */
  NOTE_TOKEN_KEY?: string;
  /** 32 bytes in unpadded base64url: the seal key is derived from it. */
  NOTE_SEAL_SECRET?: string;
}

declare namespace Cloudflare {
  interface Env {
    ANALYTICS?: AnalyticsEngineDataset;
    SERVED_MAJORS?: string;
  }
}
