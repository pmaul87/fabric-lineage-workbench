# Standalone lineage explorer context

This repository is a static React + TypeScript application for exploring Microsoft Fabric lineage. It is not a Fabric Extensibility Toolkit workload.

## Architecture

- The root Vite application runs entirely in the browser; it has no backend, database, or telemetry.
- `src/workers/lineage.worker.ts` validates snapshots, parses live definitions, builds graph indexes, searches assets, and computes lineage.
- `src/types/snapshot.ts` defines the versioned `schemaVersion: "1.0"` contract shared by the sample, uploads, live API mapping, and exporter.
- `exporter/export_lineage_snapshot.py` uses the caller's Fabric identity and writes a local JSON snapshot.
- Optional live access uses MSAL Authorization Code Flow with PKCE and direct Fabric API calls.

## Development

- Install and run with `npm install` and `npm run dev`; build with `npm run build`.
- Keep fine-grained columns, measures, report pages, and visuals out of the default overview canvas. Reveal them through search or focused tracing.
- Keep parsing and graph traversal off the UI thread in the Web Worker.
- Do not add a workload host SDK, server, database, telemetry, secrets, or token persistence outside MSAL.
- Report restricted Fabric APIs and incomplete definitions as warnings; do not fabricate lineage.

See the root [README](../../README.md) for snapshot usage, exporter permissions, and self-hosting.
