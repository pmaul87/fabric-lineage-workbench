# Copilot instructions

This repository is a standalone, client-side React + TypeScript lineage explorer. Do not add a Fabric workload host, backend service, database, or telemetry. Keep snapshot processing and graph traversal in the browser Web Worker.

- Use the `schemaVersion: "1.0"` contract in `src/types/snapshot.ts` for samples, uploads, live API mapping, and the Python exporter.
- Keep fine-grained columns, measures, report pages, and visuals out of the default canvas projection. Search or deep trace should reveal only the relevant subgraph.
- Keep graph indexes in the worker and avoid blocking the UI thread with parsing or graph traversal.
- Treat live access as optional browser MSAL + PKCE, never embed a client secret or persist access tokens outside MSAL's configured browser cache.
- Keep exporter output local and report access/definition errors rather than fabricating lineage.
- Validate changes with `npm run build`; Python exporter changes can be checked with `python -m py_compile exporter/export_lineage_snapshot.py`.

See [README.md](../README.md) for running, exporting, and self-hosting.
