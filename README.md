# Public Log witness

This branch holds one file per sealed day of the Chess Relay's Public Log: `witness/<day>.txt`, the
day's fingerprint as the Relay served it when the day was first witnessed. The workflow
`.github/workflows/log-witness.yml` on `main` writes it once a day after verifying the whole log with
`scripts/verify-log.mjs`, and fails if a day already witnessed is later served with another
fingerprint. Each day's fingerprint covers the day before, so a witnessed fingerprint fixes every day
up to it. The format is in `docs/protocol.md`, "The Public Log".

Nothing else goes on this branch.
