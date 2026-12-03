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

export interface CatalogEntry {
  id: string;
  workspaceId: string;
  workspaceName: string;
  name: string;
  type: SnapshotItem["type"];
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

interface RelationsResult {
  items: SnapshotItem[];
  relations: SnapshotRelation[];
  workspaces: SnapshotWorkspace[];
  warnings: string[];
}

interface ActiveConnection {
  token: string;
  itemsById: Map<string, CatalogEntry>;
  relationCache: Map<string, Promise<RelationsResult>>;
}

interface InitializedClient {
  key: string;
  client: PublicClientApplication;
  initialization: Promise<void>;
  initialized: boolean;
}

let activeConnection: ActiveConnection | undefined;
let initializedClient: InitializedClient | undefined;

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

export async function initializeFabricAuth(clientId: string, tenantId: string): Promise<void> {
  const trimmedClientId = clientId.trim();
  const trimmedTenantId = tenantId.trim();
  if (!trimmedClientId || !trimmedTenantId) return;

  const key = `${trimmedClientId}|${trimmedTenantId}`;
  if (initializedClient?.key === key) {
    const clientState = initializedClient;
    try {
      await clientState.initialization;
      clientState.initialized = true;
    } catch (error) {
      if (initializedClient === clientState) initializedClient = undefined;
      throw error;
    }
    return;
  }

  const client = new PublicClientApplication({
    auth: {
      clientId: trimmedClientId,
      authority: `https://login.microsoftonline.com/${trimmedTenantId}`,
      redirectUri: `${window.location.origin}${import.meta.env.BASE_URL}`,
    },
    cache: { cacheLocation: "sessionStorage" },
  });
  const initialization = client.initialize();
  const clientState: InitializedClient = { key, client, initialization, initialized: false };
  initializedClient = clientState;
  try {
    await initialization;
    clientState.initialized = true;
  } catch (error) {
    if (initializedClient === clientState) initializedClient = undefined;
    throw error;
  }
}

export async function connectToFabric(
  clientId: string,
  tenantId: string,
): Promise<CatalogEntry[]> {
  const key = `${clientId.trim()}|${tenantId.trim()}`;
  if (!clientId.trim() || !tenantId.trim()) {
    throw new Error("Enter both an Entra application client ID and tenant ID.");
  }
  if (initializedClient?.key !== key || !initializedClient.initialized) {
    throw new Error("Secure sign-in is still initializing. Wait a moment and try again.");
  }

  const client = initializedClient.client;
  const loginPromise = client.loginPopup({ scopes: SCOPES, prompt: "select_account" });
  const login = await loginPromise;
  if (!login.account) throw new Error("Microsoft Entra sign-in did not return an account.");
  const token = login.accessToken;
  if (!token) throw new Error("Microsoft Entra sign-in completed without a Fabric access token.");
  const api = `${FABRIC_API}/workspaces`;
  const fabricWorkspaces = await getAll<FabricWorkspace>(api, token);
  const catalogEntries = (await mapLimited(fabricWorkspaces, 6, async (workspace) => {
    const workspaceItems = await getAll<FabricItem>(
      `${api}/${encodeURIComponent(workspace.id)}/items`,
      token,
    );
    return workspaceItems.map((item) => ({
      id: item.id,
      workspaceId: workspace.id,
      workspaceName: workspace.displayName,
      name: item.displayName,
      type: normalizeItemType(item.type),
    }));
  })).flat().sort((a, b) =>
    a.name.localeCompare(b.name) || a.workspaceName.localeCompare(b.workspaceName),
  );
  activeConnection = {
    token,
    itemsById: new Map(catalogEntries.map((item) => [item.id, item])),
    relationCache: new Map(),
  };
  return catalogEntries;
}

async function getRelatedItems(root: CatalogEntry): Promise<RelationsResult> {
  if (!activeConnection) throw new Error("Connect to Fabric and choose an item first.");
  const { token } = activeConnection;
  const api = `${FABRIC_API}/workspaces`;
  const workspaceMap = new Map<string, SnapshotWorkspace>();
  const warnings: string[] = [];
  const relatedItems = new Map<string, SnapshotItem>([[root.id, {
    id: root.id,
    workspaceId: root.workspaceId,
    name: root.name,
    type: root.type,
  }]]);
  const relationMap = new Map<string, SnapshotRelation>();

  await Promise.all((["upstream", "downstream"] as const).map(async (direction) => {
    const relationUrl =
      `${api}/${encodeURIComponent(root.workspaceId)}/items/${encodeURIComponent(root.id)}` +
      `/relations/${direction}?beta=true`;
    let body: FabricRelationResponse;
    try {
      body = await (await request(relationUrl, token)).json() as FabricRelationResponse;
    } catch (error) {
      warnings.push(`${direction} relations unavailable: ${error instanceof Error ? error.message : "unknown error"}`);
      return;
    }
    for (const workspace of body.workspaces ?? []) {
      workspaceMap.set(workspace.id, { id: workspace.id, name: workspace.displayName });
    }
    for (const item of body.items ?? []) {
      relatedItems.set(item.id, {
        id: item.id,
        workspaceId: item.workspaceId,
        name: item.displayName,
        type: normalizeItemType(item.type),
      });
      if (!workspaceMap.has(item.workspaceId)) {
        const catalogWorkspace = [...activeConnection!.itemsById.values()]
          .find((entry) => entry.workspaceId === item.workspaceId);
        workspaceMap.set(item.workspaceId, {
          id: item.workspaceId,
          name: catalogWorkspace?.workspaceName ?? item.workspaceId,
        });
      }
    }
    for (const relation of body.relations ?? []) {
      const snapshotRelation = {
        id: `${relation.dependentOnItemId}-${relation.itemId}-${relation.relationType}`,
        fromId: relation.dependentOnItemId,
        toId: relation.itemId,
        kind: relation.relationType || "dependsOn",
      };
      relationMap.set(snapshotRelation.id, snapshotRelation);
    }
  }));
  const rootWorkspace = activeConnection.itemsById.get(root.id)?.workspaceId;
  const rootWorkspaceName = [...activeConnection.itemsById.values()]
    .find((entry) => entry.workspaceId === rootWorkspace)?.workspaceName;
  workspaceMap.set(root.workspaceId, {
    id: root.workspaceId,
    name: rootWorkspaceName ?? root.workspaceName,
  });
  return {
    items: [...relatedItems.values()],
    relations: [...relationMap.values()],
    workspaces: [...workspaceMap.values()],
    warnings,
  };
}

function getCachedRelatedItems(root: CatalogEntry): Promise<RelationsResult> {
  if (!activeConnection) throw new Error("Connect to Fabric and choose an item first.");
  const cached = activeConnection.relationCache.get(root.id);
  if (cached) return cached;
  const result = getRelatedItems(root);
  activeConnection.relationCache.set(root.id, result);
  return result;
}

export async function previewRelatedEntities(
  rootItemId: string,
): Promise<{ count: number | null; warnings: string[] }> {
  if (!activeConnection) throw new Error("Connect to Fabric before selecting an item.");
  const root = activeConnection.itemsById.get(rootItemId);
  if (!root) throw new Error("The selected item is not in the Fabric catalog.");
  let result: RelationsResult;
  try {
    result = await getCachedRelatedItems(root);
  } catch (error) {
    activeConnection.relationCache.delete(root.id);
    throw error;
  }
  return {
    count: result.warnings.length === 2 ? null : result.items.length - 1,
    warnings: result.warnings,
  };
}

export async function loadRelatedEntities(
  rootItemId: string,
): Promise<{ json: string; warnings: string[]; relatedCount: number }> {
  if (!activeConnection) throw new Error("Connect to Fabric before loading lineage.");
  const root = activeConnection.itemsById.get(rootItemId);
  if (!root) throw new Error("The selected item is not in the Fabric catalog.");
  let related: RelationsResult;
  try {
    related = await getCachedRelatedItems(root);
  } catch (error) {
    activeConnection.relationCache.delete(root.id);
    throw error;
  }
  const relatedIds = new Set(related.items.map((item) => item.id));
  const definitionWarnings: string[] = [];
  const definitions = await mapLimited(
    related.items
      .filter((item) => item.type === "SemanticModel" || item.type === "Report"),
    6,
    async (item) => {
      const definitionUrl =
        `${FABRIC_API}/workspaces/${encodeURIComponent(item.workspaceId)}` +
        `/items/${encodeURIComponent(item.id)}/getDefinition`;
      try {
        return {
          itemId: item.id,
          itemType: item.type,
          bodyText: await getDefinition(definitionUrl, activeConnection!.token),
        };
      } catch (error) {
        definitionWarnings.push(
          `${item.name}: definition unavailable (${error instanceof Error ? error.message : "unknown error"}).`,
        );
        return undefined;
      }
    },
  );
  const payload: LivePayload = {
    kind: "live",
    generatedAt: new Date().toISOString(),
    workspaces: related.workspaces,
    items: related.items,
    relations: related.relations.filter((relation) =>
      relatedIds.has(relation.fromId) && relatedIds.has(relation.toId),
    ),
    definitions: definitions.filter((definition): definition is LiveDefinition => !!definition),
  };
  return {
    json: JSON.stringify(payload),
    warnings: [...related.warnings, ...definitionWarnings],
    relatedCount: related.items.length - 1,
  };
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
