# Fabric Blast Radius & Lineage Explorer

A standalone React + TypeScript application for exploring Microsoft Fabric lineage from a built-in sample, a local JSON snapshot, or your own browser-authenticated Fabric session. It runs without a workload host, backend, database, or telemetry service. Snapshot parsing, indexing, search, and blast-radius traversal happen locally in the browser; the optional live mode sends requests directly from the browser to Microsoft Fabric APIs.

## Architecture

```mermaid
flowchart LR
    subgraph Customer["Customer-controlled environment"]
      Fabric["Microsoft Fabric REST APIs"]
      Exporter["Python snapshot exporter\n(az login or notebook token)"]
      Snapshot["lineage-snapshot.json\n(schemaVersion 1.0)"]
      Host["Static hosting\nAzure SWA / Nginx / Docker"]
      Browser["React + TypeScript app"]
      Worker["Web Worker\nparse · validate · index · trace"]
      Graph["Progressive lineage canvas\nitem/table overview by default"]
      Fabric -->|"local operator identity"| Exporter
      Exporter --> Snapshot
      Snapshot -->|"local file upload"| Worker
      Host --> Browser
      Browser --> Worker
      Worker -->|"indexes + search + hop depths"| Browser
      Browser --> Graph
    end
    Browser -->|"optional MSAL PKCE token; direct API calls"| Fabric
```

The static bundle has no server-side runtime. The Web Worker builds upstream, downstream, and parent/child indexes and performs searches and transitive traversal away from the UI thread. The canvas starts with workspace, item, and table nodes; columns, measures, report pages, and visuals are revealed for a selected/search-matched asset or in **Deep Trace Mode**, rather than drawing every fine-grained node at once.

## Quick start

Requirements: Node.js 20+ and npm.

In PowerShell, change to the folder where you cloned this repository (replace the example path with yours), then install dependencies and start Vite:

```powershell
cd "C:\path\to\fabric-lineage-workbench"
npm ci
npm run dev
```

Open the **Local** URL printed by Vite, normally `http://localhost:5173/`. The built-in multi-workspace sample loads automatically; no Entra app, Fabric account, or network connection is required to try it. Search for `Net Sales`, select a field or visual, or click a graph node to inspect upstream lineage and downstream impact. To try your own data, drag a snapshot JSON file onto the page or choose **Open snapshot**.

To stop the development server, press **Ctrl+C** in that PowerShell window. To test the production build locally instead:

```powershell
npm run build
npm run preview -- --host 127.0.0.1
```

Open the preview URL printed by Vite, normally `http://127.0.0.1:4173/`, and press **Ctrl+C** when finished. The `dist/` folder is the self-contained static site; production hosting serves those files and does not need a Node server.

### Try live Fabric sign-in locally

The sample and uploaded snapshots work without sign-in. Live mode is optional and requires an Entra app registration:

1. In the Entra admin center, register a **single-tenant** application and add a **Single-page application (SPA)** redirect URI of `http://localhost:5173/` (for the Vite development server). If you test with the production preview server on port 4173, also register `http://127.0.0.1:4173/`.
2. Add the delegated Microsoft Fabric API permissions `Workspace.Read.All` and `Item.ReadWrite.All`, and have an administrator grant consent if your organization requires it. The signed-in user also needs access to the Fabric workspaces and items.
3. Start `npm run dev`, select **Live connection** in the app, and enter the Entra **Application (client) ID** and **Directory (tenant) ID**. Once the sign-in button is enabled, click it and sign in with your work or school account.
4. Search the catalog, select one item, review its related-item count, then choose **Load … related items**.

Register the full redirect URI for the URL you are actually using; it must match exactly. Allow pop-ups for the local site. No client secret is needed or accepted. Catalog/sign-in failures are shown in the dialog; live lineage coverage also depends on the Fabric APIs and permissions available to your tenant.

### Publish with GitHub Pages

This repository includes `.github/workflows/deploy-github-pages.yml`. It builds the Vite app with the repository subpath and deploys `dist/` to GitHub Pages; no server, API key, or GitHub Actions secret is required.

1. Push or merge the workflow onto the repository's `main` branch. The workflow deploys on a qualifying push to `main`, or can be started manually from the repository's **Actions** tab with **Deploy to GitHub Pages** → **Run workflow**.
2. In GitHub, open **Settings → Pages** and set **Build and deployment → Source** to **GitHub Actions**.
3. Open **Actions → Deploy to GitHub Pages**, wait for the build and deploy jobs to succeed, then open the deployment URL shown on the run (or under **Settings → Pages**). For this project repository the URL is typically `https://pmaul87.github.io/fabric-lineage-workbench/`.
4. Use the published app like the local one: the sample works immediately, and **Open snapshot** loads a JSON file in your browser. The hosted app is static; user snapshots are not uploaded.

To enable live sign-in on Pages, add the exact published app URL, including `/fabric-lineage-workbench/`, as a **SPA redirect URI** on your Entra app registration. Then enter that same app's client and tenant IDs under **Live connection**. Keep the local redirect URI too if you also want local live sign-in. If the repository name or Pages URL changes, update the Vite `--base` argument in the workflow and the Entra redirect URI accordingly. GitHub Pages provides hosting only; it does not grant Fabric access—the signed-in user still needs appropriate workspace permissions and tenant consent.

## Snapshot exporter

Run the exporter from a trusted customer-controlled workstation or Fabric Notebook environment:

```powershell
az login
python .\exporter\export_lineage_snapshot.py `
  --workspace-id "<workspace-guid>" `
  --workspace-id "<another-workspace-guid>" `
  --output ".\lineage-snapshot.json"
```

It collects workspace/item inventory and upstream/downstream item relations from Fabric's beta Core Items relation endpoints (`?beta=true`); it requests readable semantic model and report definitions to extract TMDL tables, columns, DAX measure dependencies, detectable M query dependencies, PBIR pages, visuals, and visual field references. Relation APIs may change or throttle, and item definitions require `Item.ReadWrite.All` (or an applicable item-specific read/write scope) and item read/write permission. Fabric can restrict either endpoint. Such restrictions are reported to stderr, and the exporter writes the accessible inventory as a partial snapshot instead of fabricating data. Review warnings before treating an export as complete.

The exporter uses `az account get-access-token` after `az login`. A notebook integration can instead provide a short-lived `FABRIC_ACCESS_TOKEN` environment variable from its supported identity mechanism. Never commit tokens, place them in arguments or source, or add them to the snapshot. The JSON can contain sensitive workspace and model metadata; store and share it according to customer policy. See [exporter/README.md](exporter/README.md) for permissions, coverage, diagnostics, and the complete schema example.

The versioned contract uses `schemaVersion: "1.0"` and requires `generatedAt`, `workspaces`, `items`, `relations`, `tables`, `columns`, `measures`, `reportPages`, and `visuals`. IDs are unique strings. Relation/dependency direction is upstream source to downstream consumer. The browser validates the schema version and parent references in its worker and gives a useful error for unsupported or malformed files.

## Customer self-hosting

### Azure Static Web Apps

Build the static bundle in CI or locally, then deploy the contents of `dist/` using your organization's Azure Static Web Apps process. For a build pipeline, use `npm ci` followed by `npm run build`; set the artifact/output directory to `dist`. Configure a single-page-app fallback to `/index.html` when your hosting setup does not already provide SPA routing. This application does not require Azure Functions, an API backend, or any app settings.

### Internal Nginx or Docker static hosting

Copy `dist/` into an internal static web root and configure SPA fallback. Example Nginx location:

```nginx
server {
    listen 8080;
    server_name _;
    root /usr/share/nginx/html;
    index index.html;

    location / {
        try_files $uri $uri/ /index.html;
    }

    location ~* \.(js|css|svg|png|woff2?)$ {
        try_files $uri =404;
        add_header Cache-Control "public, max-age=31536000, immutable";
    }
}
```

For a container image, use an approved Nginx image and copy the built `dist/` directory to `/usr/share/nginx/html`. Serve the app over HTTPS if enabling live sign-in. Local snapshot mode works without Entra configuration or network access.

### Optional single-tenant Entra SPA registration

Live mode uses OAuth 2.0 Authorization Code Flow with PKCE through `@azure/msal-browser`; this is delegated sign-in as your work or school user, not application-only authentication. In your tenant, register a **single-tenant** SPA application and add the exact self-hosted origin/redirect URI (for example `https://lineage.internal.example/`). Configure `Workspace.Read.All` and `Item.ReadWrite.All` delegated Fabric API permissions approved by your administrator. The latter is required to fetch definitions and is accepted by the relation APIs as an alternative to `Item.Read.All`. In **Live connection**, enter the Entra application client ID and tenant ID, then sign in with the account selector. If sign-in does not open, confirm the SPA redirect URI exactly matches the app origin and allow pop-ups for that origin. The app initializes MSAL before enabling the sign-in action so the browser does not block the OAuth popup. After sign-in, browse the catalog, select one root item, review its related-item count, then load that lineage. The app lists workspace items for the picker but only requests relations and definitions for the selected item and the related items returned by Fabric. It never asks for or accepts a client secret. MSAL caches tokens in session storage. The browser calls Fabric APIs directly, so the signed-in user must have access to the selected content and browser CORS/network policy must permit the Fabric API origin.

Live API coverage depends on the tenant's permissions and available Fabric endpoints. Failed relation/definition reads appear as partial-result warnings in the browser console; use the exporter for a durable snapshot with visible stderr diagnostics when a complete reviewable file is preferred.

If live loading succeeds but reports `0 tables`, `0 columns`, `0 measures`, or `0 visuals`, the API did not return definitions containing those details, so Deep Trace cannot display them. The app now shows the parsed detail counts and the Fabric definition warnings after a live load. In particular, if Fabric says a Direct Lake semantic model cannot be loaded because the capacity does not support Direct Lake mode, the model's definition cannot be extracted in that capacity. Use a Power BI/Fabric capacity that supports Direct Lake, or select a model whose definition Fabric can return. Deep Trace can reveal only metadata present in the loaded snapshot; it cannot bypass Fabric capacity or definition API restrictions.

## Privacy and security

- No application backend, persistence database, analytics, or external telemetry is included.
- Uploaded snapshots remain in browser memory and are not transmitted by the app.
- The exporter writes only to the local path specified by the operator.
- Live mode makes only direct Fabric API requests initiated by the signed-in user. No token is sent to this repository or an application server.
- Treat snapshots and DAX/model metadata as customer data and follow your retention and access-control policies.

## Development

- `src/components/LineageGraphView.tsx` adapts the existing React Flow lineage canvas and node rendering.
- `src/workers/lineage.worker.ts` validates snapshots, builds graph/index data, derives DAX and visual dependencies, searches all node levels, and calculates hop depths.
- `src/data/sampleSnapshot.json` is the default sample using the same schema as exporter output.
- `exporter/export_lineage_snapshot.py` is the local Fabric metadata exporter.

The graph index keeps dependency adjacency separate from structural parent/child relationships. With no selection, the details panel provides a searchable, paginated inventory of elements; selecting one opens its asset details and downstream impact. Impact counts are rolled up by item, table, column, measure, report page, and report visual; the inspector also reports impacted workspaces outside the selected asset's workspace and can copy a Markdown summary.
