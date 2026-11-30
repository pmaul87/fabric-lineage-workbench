# Fabric lineage snapshot exporter

The exporter runs on the operator's machine or in a Fabric Notebook session. It reads Fabric metadata using the caller's Entra identity and writes one local `lineage-snapshot.json` file. It does not upload data to a service.

## Requirements and permissions

- Python 3.10 or later; no third-party Python packages are required.
- Either Azure CLI with an active Fabric-capable sign-in, or a short-lived access token supplied as `FABRIC_ACCESS_TOKEN`.
- Read access to the chosen workspaces and their items. The item-relations beta endpoints require read permission and either `Item.Read.All` or `Item.ReadWrite.All`; this exporter passes the required `beta=true` query parameter.
- Getting item definitions requires read **and write** permission for the item and `Item.ReadWrite.All` (or an applicable item-specific `*.ReadWrite.All` scope). Definition access can also be restricted by item type, tenant settings, or API availability; failures are written as warnings to stderr and the rest of the snapshot is still produced.
- Fabric API scopes/permissions should be least-privilege. The interactive CLI path gets a token for `https://api.fabric.microsoft.com`; tenant administrators control the user's effective Fabric access.

Do not put access tokens in command-line arguments, source files, or the output JSON. In a notebook, use the notebook's supported identity/token integration to set `FABRIC_ACCESS_TOKEN` for the process; token acquisition is intentionally not automated inside the exporter.

## Run locally

```powershell
az login
python .\exporter\export_lineage_snapshot.py `
  --workspace-id "<workspace-guid>" `
  --workspace-id "<another-workspace-guid>" `
  --output ".\lineage-snapshot.json"
```

On macOS/Linux, use `python3` and the equivalent shell line continuations. The script reads workspace/item inventory, requests upstream and downstream relations from the Fabric Core Items API, and requests semantic model and report definitions. It decodes supported inline definition parts, extracts TMDL tables/columns/measures, DAX dependencies, and dependencies between semantic-model tables where an M partition references another named query. It reads PBIR page/visual definitions where available. The relation API is currently beta and Microsoft may change or throttle it.

From a customer-controlled notebook process with a Fabric token already obtained:

```bash
export FABRIC_ACCESS_TOKEN="<short-lived token from the notebook identity>"
python exporter/export_lineage_snapshot.py --workspace-id "<workspace-guid>" --output lineage-snapshot.json
unset FABRIC_ACCESS_TOKEN
```

Use the platform's secret/token facility rather than writing a token to a notebook cell or file. The output is a static data file and may contain names, expressions, and workspace topology; keep it in approved customer storage and handle it according to your organization's classification rules.

## Coverage and diagnostics

The exporter includes version `1.0` of the browser application's snapshot contract:

- Workspaces, items, and available item-to-item relations (including related workspaces/items returned by the relation APIs).
- Semantic model tables, columns, DAX measure expressions and dependencies detectable from qualified DAX references, plus M query dependencies detectable from named TMDL partition references.
- Report pages, visuals, visual type, and field/measure references present in readable PBIR definitions.

Fabric definitions vary by item type and API version. The exporter does not invent metadata when Fabric denies access or returns an unsupported definition. It reports the item and HTTP/API error to stderr; inventory and successfully read definitions remain in the output. Review those warnings before relying on completeness. Query/M lineage is represented only where Fabric provides an item relation; this exporter does not execute queries or inspect customer data rows.

## Snapshot contract

`schemaVersion` must be `"1.0"`. Arrays are always present, even when a definition is unavailable:

```json
{
  "schemaVersion": "1.0",
  "generatedAt": "2026-01-15T10:00:00Z",
  "workspaces": [{ "id": "workspace-id", "name": "Analytics" }],
  "items": [{ "id": "item-id", "workspaceId": "workspace-id", "name": "Sales Model", "type": "SemanticModel" }],
  "relations": [{ "id": "relation-id", "fromId": "upstream-item-id", "toId": "downstream-item-id", "kind": "uses" }],
  "tables": [{ "id": "table-id", "itemId": "item-id", "name": "Sales", "dependencyIds": ["source-table-id"] }],
  "columns": [{ "id": "column-id", "tableId": "table-id", "name": "NetAmount", "dataType": "Decimal" }],
  "measures": [{ "id": "measure-id", "itemId": "item-id", "tableId": "table-id", "name": "Net Sales", "expression": "SUM ( Sales[NetAmount] )", "dependencyIds": ["column-id"] }],
  "reportPages": [{ "id": "page-id", "reportId": "report-id", "name": "Summary" }],
  "visuals": [{ "id": "visual-id", "pageId": "page-id", "name": "Sales card", "type": "card", "references": [{ "tableName": "Sales", "objectName": "Net Sales", "objectType": "measure" }] }]
}
```

Dependency edges point from the upstream/source asset to its downstream consumer. For a table's `dependencyIds`, each ID identifies a source table/query consumed by that table. IDs must be unique within the snapshot. The application validates schema version, required arrays, and parent references in its Web Worker before displaying a graph.
