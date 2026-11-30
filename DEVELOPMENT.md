# Development

This repository is a static React + TypeScript application. It has no workload host, backend service, or database.

## Run locally

```bash
npm install
npm run dev
```

The built-in sample is loaded on startup. To inspect another dataset, upload or drag a version `1.0` `lineage-snapshot.json` file into the app. The snapshot contract and local exporter are documented in [README.md](README.md) and [exporter/README.md](exporter/README.md).

## Build

```bash
npm run build
```

The build type-checks TypeScript and creates a static `dist/` directory. Serve that directory with any static host that supports SPA fallback to `index.html`.

## Source layout

- `src/App.tsx`: sample/upload/live entry points, search, inspector, and progressive canvas projection.
- `src/types/snapshot.ts`: shared versioned snapshot contract and runtime schema validation.
- `src/workers/lineage.worker.ts`: snapshot parsing, validation, graph construction, adjacency indexes, search, and blast-radius traversal.
- `src/components/LineageGraphView.tsx`: the adapted React Flow canvas and lineage node rendering.
- `src/services/fabricLive.ts`: optional browser MSAL authentication and direct Fabric API reads.
- `exporter/export_lineage_snapshot.py`: customer-run local/Notebook exporter.

## Data handling

Snapshot files are parsed in a Web Worker and are not uploaded. Live mode requests only the permissions configured in the customer's Entra SPA application and calls Fabric directly from the browser. Do not add analytics, server persistence, secrets, or customer data fixtures.
