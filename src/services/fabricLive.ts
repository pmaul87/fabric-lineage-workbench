import { PublicClientApplication } from "@azure/msal-browser";
import type { SnapshotItem, SnapshotRelation, SnapshotWorkspace } from "../types/snapshot";

const FABRIC_API = "https://api.fabric.microsoft.com/v1";
const SCOPES = [
  "https://api.fabric.microsoft.com/Workspace.Read.All",
  "https://api.fabric.microsoft.com/Item.ReadWrite.All",
];

interface FabricPage<T> {
  value?: T[];
  continuationToken?: string;
  continuationUri?: string;
}

interface FabricWorkspace {
  id: string;
  displayName: string;
}

interface FabricItem {
  id: string;
  displayName: string;
  type: string;
}

interface FabricRelationResponse {
  items?: Array<{ id: string; workspaceId: string; displayName: string; type: string }>;
  workspaces?: Array<{ id: string; displayName: string }>;
  relations?: Array<{ itemId: string; dependentOnItemId: string; relationType: string }>;
}

interface LiveDefinition {
  itemId: string;
  itemType: SnapshotItem["type"];
  bodyText: string;
}

interface LivePayload {
  kind: "live";
  generatedAt: string;
  workspaces: SnapshotWorkspace[];
  items: SnapshotItem[];
  relations: SnapshotRelation[];
  definitions: LiveDefinition[];
}

async function getAll<T>(url: string, token: string): Promise<T[]> {
  const results: T[] = [];
  let nextUrl: string | undefined = url;
  while (nextUrl) {
    const response = await request(nextUrl, token);
    const page = (await response.json()) as FabricPage<T>;
    results.push(...(page.value ?? []));
    nextUrl = page.continuationUri;
    if (!nextUrl && page.continuationToken) {
      nextUrl = `${url}${url.includes("?") ? "&" : "?"}continuationToken=${encodeURIComponent(page.continuationToken)}`;
    }
  }
  return results;
}

async function request(
  url: string,
  token: string,
  init?: RequestInit,
): Promise<Response> {
  for (let attempt = 0; attempt < 6; attempt++) {
    const response = await fetch(url, {
      ...init,
      headers: {
        Authorization: `Bearer ${token}`,
        ...(init?.headers ?? {}),
      },
    });
    if (response.ok) return response;
    if (response.status === 429 || response.status >= 500) {
      if (attempt < 5) {
        const retryAfter = Number(response.headers.get("Retry-After") ?? "0");
        const delaySeconds = Number.isFinite(retryAfter) ? retryAfter : 0;
        await new Promise((resolve) => setTimeout(resolve, Math.max(delaySeconds, Math.min(2 ** attempt, 30)) * 1000));
        continue;
      }
    }
    throw new Error(`Fabric API request failed (${response.status}): ${await response.text()}`);
  }
  throw new Error("Fabric API request failed after retries.");
}

async function getDefinition(url: string, token: string): Promise<string> {
  const response = await request(url, token, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: "{}",
  });
  if (response.status === 200) return response.text();
  if (response.status !== 202) {
    throw new Error(`Unexpected Fabric definition response (${response.status}).`);
  }

  const operationUrl = response.headers.get("Location");
  if (!operationUrl) throw new Error("Fabric definition operation did not include a Location header.");
  let delaySeconds = Number(response.headers.get("Retry-After") ?? "2");
  if (!Number.isFinite(delaySeconds)) delaySeconds = 2;
  for (let attempt = 0; attempt < 90; attempt++) {
    await new Promise((resolve) => setTimeout(resolve, Math.max(delaySeconds, 1) * 1000));
    const operationResponse = await request(operationUrl, token);
    const operation = await operationResponse.json() as {
      status?: string;
      resourceLocation?: string;
      result?: unknown;
      error?: unknown;
    };
    const status = operation.status?.toLowerCase();
    if (status === "succeeded" || status === "completed") {
      if (operation.resourceLocation) {
        return JSON.stringify(await (await request(operation.resourceLocation, token)).json());
      }
      if (operation.result) return JSON.stringify(operation.result);
      throw new Error("Fabric definition operation succeeded without a result.");
    }
    if (status === "failed" || status === "cancelled") {
      throw new Error(`Fabric definition operation ${status}: ${JSON.stringify(operation.error ?? "no details")}`);
    }
    delaySeconds = Number(operationResponse.headers.get("Retry-After") ?? "2");
    if (!Number.isFinite(delaySeconds)) delaySeconds = 2;
  }
  throw new Error("Fabric definition request timed out while waiting for the Fabric operation.");
}

async function mapLimited<T, R>(
  values: T[],
  concurrency: number,
  callback: (value: T) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(values.length);
  let nextIndex = 0;
  await Promise.all(Array.from({ length: Math.min(concurrency, values.length) }, async () => {
    while (nextIndex < values.length) {
      const currentIndex = nextIndex++;
      results[currentIndex] = await callback(values[currentIndex]);
    }
  }));
  return results;
}

export async function connectToFabric(
  clientId: string,
  tenantId: string,
  workspaceIdInput: string,
): Promise<{ json: string; warnings: string[] }> {
  if (!clientId.trim() || !tenantId.trim()) {
    throw new Error("Enter both an Entra application client ID and tenant ID.");
  }

  const client = new PublicClientApplication({
    auth: {
      clientId: clientId.trim(),
      authority: `https://login.microsoftonline.com/${tenantId.trim()}`,
      redirectUri: window.location.origin,
    },
    cache: { cacheLocation: "sessionStorage" },
  });
  await client.initialize();
  const login = await client.loginPopup({ scopes: SCOPES });
  if (!login.account) throw new Error("Microsoft Entra sign-in did not return an account.");
  const tokenResult = await client.acquireTokenSilent({ account: login.account, scopes: SCOPES }).catch(() =>
    client.acquireTokenPopup({ account: login.account!, scopes: SCOPES }),
  );
  const token = tokenResult.accessToken;
  const api = `${FABRIC_API}/workspaces`;
  const fabricWorkspaces = await getAll<FabricWorkspace>(api, token);
  const availableWorkspaceMap = new Map<string, SnapshotWorkspace>(fabricWorkspaces.map((workspace) => [workspace.id, {
    id: workspace.id,
    name: workspace.displayName,
  }]));
  const requestedWorkspaceIds = [...new Set(
    workspaceIdInput.split(/[,\s]+/).map((id) => id.trim()).filter(Boolean),
  )];
  const unknownWorkspaceIds = requestedWorkspaceIds.filter((id) => !availableWorkspaceMap.has(id));
  if (unknownWorkspaceIds.length) {
    throw new Error(`Workspace ID(s) not found in your accessible workspaces: ${unknownWorkspaceIds.join(", ")}`);
  }
  const workspaces = requestedWorkspaceIds.length
    ? requestedWorkspaceIds.map((id) => availableWorkspaceMap.get(id)!)
    : [...availableWorkspaceMap.values()];
  const workspaceMap = new Map(workspaces.map((workspace) => [workspace.id, workspace]));

  const itemsByWorkspace = await mapLimited(workspaces, 6, async (workspace) => {
    const items = await getAll<FabricItem>(`${api}/${encodeURIComponent(workspace.id)}/items`, token);
    return items.map((item) => ({
      raw: item,
      workspaceId: workspace.id,
      item: {
        id: item.id,
        workspaceId: workspace.id,
        name: item.displayName,
        type: normalizeItemType(item.type),
      } satisfies SnapshotItem,
    }));
  });
  const itemRows = itemsByWorkspace.flat();
  const items = itemRows.map((row) => row.item);
  const warnings: string[] = [];
  const itemMetadata = await mapLimited(itemRows, 6, async ({ raw, workspaceId, item }) => {
    const relations: SnapshotRelation[] = [];
    const definitions: LiveDefinition[] = [];
    const relatedItems: SnapshotItem[] = [];
    for (const direction of ["upstream", "downstream"] as const) {
      const relationUrl = `${api}/${encodeURIComponent(workspaceId)}/items/${encodeURIComponent(raw.id)}/relations/${direction}?beta=true`;
      try {
        const relationBody = await (await request(relationUrl, token)).json() as FabricRelationResponse;
        relations.push(...(relationBody.relations ?? []).map((relation) => ({
          id: `${relation.dependentOnItemId}-${relation.itemId}-${relation.relationType}`,
          fromId: relation.dependentOnItemId,
          toId: relation.itemId,
          kind: relation.relationType || "dependsOn",
        })));
        for (const relatedWorkspace of relationBody.workspaces ?? []) {
          workspaceMap.set(relatedWorkspace.id, {
            id: relatedWorkspace.id,
            name: relatedWorkspace.displayName,
          });
        }
        for (const relatedItem of relationBody.items ?? []) {
          if (!workspaceMap.has(relatedItem.workspaceId)) {
            workspaceMap.set(relatedItem.workspaceId, {
              id: relatedItem.workspaceId,
              name: relatedItem.workspaceId,
            });
          }
          relatedItems.push({
            id: relatedItem.id,
            workspaceId: relatedItem.workspaceId,
            name: relatedItem.displayName,
            type: normalizeItemType(relatedItem.type),
          });
        }
      } catch (error) {
        warnings.push(`${item.name}: ${direction} relations unavailable (${error instanceof Error ? error.message : "unknown error"}).`);
      }
    }

    if (item.type === "SemanticModel" || item.type === "Report") {
      const definitionUrl = `${api}/${encodeURIComponent(workspaceId)}/items/${encodeURIComponent(raw.id)}/getDefinition`;
      try {
        definitions.push({ itemId: item.id, itemType: item.type, bodyText: await getDefinition(definitionUrl, token) });
      } catch (error) {
        warnings.push(`${item.name}: definition could not be fetched (${error instanceof Error ? error.message : "unknown error"}).`);
      }
    }
    return { relations, definitions, relatedItems };
  });

  const allItems = new Map(items.map((item) => [item.id, item]));
  for (const relatedItem of itemMetadata.flatMap((metadata) => metadata.relatedItems)) {
    allItems.set(relatedItem.id, relatedItem);
  }
  const allRelationRows = [...new Map(
    itemMetadata.flatMap((metadata) => metadata.relations).map((relation) => [relation.id, relation]),
  ).values()];
  const itemIds = new Set(allItems.keys());
  const payload: LivePayload = {
    kind: "live",
    generatedAt: new Date().toISOString(),
    workspaces: [...workspaceMap.values()],
    items: [...allItems.values()],
    relations: allRelationRows.filter((relation) => itemIds.has(relation.fromId) && itemIds.has(relation.toId)),
    definitions: itemMetadata.flatMap((metadata) => metadata.definitions),
  };
  return { json: JSON.stringify(payload), warnings };
}

function normalizeItemType(value: string): SnapshotItem["type"] {
  const normalized = value.toLowerCase();
  if (normalized.includes("lakehouse")) return "Lakehouse";
  if (normalized.includes("warehouse")) return "Warehouse";
  if (normalized.includes("dataflow")) return "Dataflow";
  if (normalized.includes("semantic") || normalized.includes("dataset")) return "SemanticModel";
  if (normalized.includes("report")) return "Report";
  if (normalized.includes("notebook")) return "Notebook";
  if (normalized.includes("pipeline")) return "Pipeline";
  return "Other";
}
