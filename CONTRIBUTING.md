# Contributing

Thanks for helping improve Fabric Blast Radius & Lineage Explorer.

## Setup and validation

Requirements: Node.js 20+, npm, and Python 3.10+ for exporter changes.

```powershell
npm ci
npm run dev
npm run build
python -m unittest discover -s exporter -p "test_*.py" -v
```

The app is a static client-side React + TypeScript project. Keep parsing, graph indexing, search, and traversal in the Web Worker; do not add a backend, database, telemetry, workload host integration, or embedded credentials.

When changing snapshot structures, update `src/types/snapshot.ts`, the sample data, worker normalization, exporter, and the schema documentation together. Exporter changes should preserve local-only output and report inaccessible Fabric metadata as warnings rather than inventing lineage.

## Pull requests

- Keep changes focused and update the README or exporter guide when behavior changes.
- Include relevant build and test results.
- Do not commit access tokens, customer snapshots, or secrets.
- Use clear commit messages and describe the problem, implementation, and validation.

For security issues, follow [SECURITY.md](SECURITY.md) rather than filing a public issue.
