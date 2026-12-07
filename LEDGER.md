# Ledger

## State (2026-12-06)

- This repository was split from yarosz/light-chess at f981530 (`relay/` with its history), with the
  scripts, workflows, ADRs, rulings and the service's privacy statement moved in. Production still
  runs light-chess ae86046, deployed by hand; nothing was deployed from here.
- `protocol/` is chessfax/protocol v2.0.0.
- The Public Log's daily witness: the `log-witness` branch here carries the branch of the same name
  from light-chess (every day witnessed there, unchanged) and continues it.

## Next

- Phase 1 of the address privacy work: the draft PR carried over from light-chess #83.
- The pull requests the release session carries over from light-chess (#81, the web client at /play;
  #74, protocol 2.1).
- Deploys from this repository (Workers Builds) and a public daily check of what runs.
