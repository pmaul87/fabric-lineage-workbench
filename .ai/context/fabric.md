# Microsoft Fabric context for lineage

Microsoft Fabric is a SaaS analytics platform organized around workspaces and items. This application reads metadata only; it does not create, modify, or delete Fabric items.

## Relevant API behavior

- The Fabric Core APIs list workspaces and items. Access is determined by the signed-in user's workspace permissions.
- Item upstream and downstream relations are available through the beta Core Items APIs:
  - `GET /v1/workspaces/{workspaceId}/items/{itemId}/relations/upstream?beta=true`
  - `GET /v1/workspaces/{workspaceId}/items/{itemId}/relations/downstream?beta=true`
- In relation responses, `dependentOnItemId` is the upstream/source item and `itemId` is its downstream consumer. Preserve this direction when creating graph edges.
- The relation APIs require item read access and `Item.Read.All` or `Item.ReadWrite.All`. They are beta, can change, and can be throttled.
- `POST /v1/workspaces/{workspaceId}/items/{itemId}/getDefinition` supports long-running operations and requires read/write permission for the item and `Item.ReadWrite.All` or an applicable item-specific read/write scope.
- Item definitions may contain TMDL or PBIR parts. API support varies by item type and tenant settings; report unavailable definitions instead of implying complete lineage.

## Application implications

- Live Fabric access is optional and happens directly in the browser through MSAL Authorization Code Flow with PKCE.
- Never embed client secrets, send tokens to an application backend, or persist access tokens outside MSAL's browser cache.
- Customer snapshot files may contain workspace topology, table/column names, and DAX expressions. Keep exports in approved customer storage.
- See the root [README](../../README.md) and [exporter guide](../../exporter/README.md) for scopes, data handling, and setup.
