import {
  SNAPSHOT_SCHEMA_VERSION,
  validateSnapshot,
  type GraphEdge,
  type GraphIndex,
  type GraphNode,
  type LineageSnapshot,
  type SnapshotVisualReference,
} from "../types/snapshot";

type WorkerRequest =
  | { id: number; type: "load"; json: string }
  | { id: number; type: "search"; query: string }
  | { id: number; type: "elements"; query: string; offset: number; limit: number }
  | { id: number; type: "trace"; nodeId: string };

let index: GraphIndex | undefined;
let snapshot: LineageSnapshot | undefined;
let nodesById = new Map<string, GraphNode>();
let edgeIds = new Set<string>();
let elementNodes: GraphNode[] = [];

const itemEntityType: Record<string, GraphNode["entityType"]> = {
  Lakehouse: "lakehouse",
  Warehouse: "warehouse",
  Dataflow: "dataflow",
  SemanticModel: "semantic_model",
  Report: "report",
  Notebook: "notebook",
};

function addToMap(map: Map<string, Set<string>>, from: string, to: string) {
  const values = map.get(from) ?? new Set<string>();
  values.add(to);
  map.set(from, values);
}

function addEdge(
  edges: GraphEdge[],
  fromNodeId: string,
  toNodeId: string,
  edgeType: string,
  upstream: Map<string, Set<string>>,
  downstream: Map<string, Set<string>>,
) {
  if (!nodesById.has(fromNodeId) || !nodesById.has(toNodeId) || fromNodeId === toNodeId) return;
  const edgeId = `${fromNodeId}__${edgeType}__${toNodeId}`;
  if (edgeIds.has(edgeId)) return;
  edgeIds.add(edgeId);
  edges.push({ edgeId, fromNodeId, toNodeId, edgeType });
  addToMap(downstream, fromNodeId, toNodeId);
  addToMap(upstream, toNodeId, fromNodeId);
}

function toRecord(map: Map<string, Set<string>>) {
  return Object.fromEntries([...map].map(([key, values]) => [key, [...values]]));
}

function unpackDefinition(bodyText: string): Array<[string, string]> {
  const body = JSON.parse(bodyText) as {
    definition?: { parts?: Array<{ path?: string; payload?: string; payloadType?: string }> };
    parts?: Array<{ path?: string; payload?: string; payloadType?: string }>;
  };
  const parts = body.definition?.parts ?? body.parts ?? [];
  return parts.flatMap((part) => {
    if (!part.path || !part.payload) return [];
    if ((part.payloadType ?? "InlineBase64").toLowerCase() !== "inlinebase64") {
      return [[part.path, part.payload] as [string, string]];
    }
    const binary = atob(part.payload);
    const bytes = Uint8Array.from(binary, (character) => character.charCodeAt(0));
    return [[part.path, new TextDecoder().decode(bytes)] as [string, string]];
  });
}

function normalizeLivePayload(value: unknown): unknown {
  if (!value || typeof value !== "object" || (value as { kind?: string }).kind !== "live") return value;
  const live = value as {
    generatedAt: string;
    workspaces: LineageSnapshot["workspaces"];
    items: LineageSnapshot["items"];
    relations: LineageSnapshot["relations"];
    definitions: Array<{ itemId: string; itemType: string; bodyText: string }>;
  };
  const result: LineageSnapshot = {
    schemaVersion: SNAPSHOT_SCHEMA_VERSION,
    generatedAt: live.generatedAt,
    workspaces: live.workspaces,
    items: live.items,
    relations: live.relations,
    tables: [],
    columns: [],
    measures: [],
    reportPages: [],
    visuals: [],
  };

  const tableIdsByItem = new Map<string, Map<string, string>>();
  const tableSources: Array<{ itemId: string; tableId: string; content: string }> = [];
  for (const definition of live.definitions) {
    const parts = unpackDefinition(definition.bodyText);
    if (definition.itemType === "SemanticModel") {
      for (const [, content] of parts) {
        const tableMatch = content.match(/^\s*table\s+['"]?([^'\r\n]+?)['"]?\s*$/m);
        if (!tableMatch) continue;
        const tableName = tableMatch[1].trim();
        const tableId = `table:${definition.itemId}:${tableName}`;
        result.tables.push({ id: tableId, itemId: definition.itemId, name: tableName });
        const itemTables = tableIdsByItem.get(definition.itemId) ?? new Map<string, string>();
        itemTables.set(tableName.toLowerCase(), tableId);
        tableIdsByItem.set(definition.itemId, itemTables);
        tableSources.push({ itemId: definition.itemId, tableId, content });
        for (const columnMatch of content.matchAll(/^\s*column\s+['"]?([^'\r\n]+?)['"]?\s*$/gm)) {
          result.columns.push({
            id: `column:${definition.itemId}:${tableName}:${columnMatch[1].trim()}`,
            tableId,
            name: columnMatch[1].trim(),
          });
        }
        for (const measureMatch of content.matchAll(/^\s*measure\s+['"]?([^'=\r\n]+?)['"]?\s*=\s*([^\r\n]*)/gm)) {
          result.measures.push({
            id: `measure:${definition.itemId}:${tableName}:${measureMatch[1].trim()}`,
            itemId: definition.itemId,
            tableId,
            name: measureMatch[1].trim(),
            expression: measureMatch[2].trim(),
          });
        }
      }
    } else if (definition.itemType === "Report") {
      parseLiveReport(definition.itemId, parts, result);
    }
  }

  for (const { itemId, tableId, content } of tableSources) {
    const sourceStart = content.search(/^\s*source\s*=/im);
    if (sourceStart < 0) continue;
    const source = content.slice(sourceStart);
    const tableIds = tableIdsByItem.get(itemId);
    const dependencies = new Set<string>();
    for (const match of source.matchAll(/#"(.*?)"/g)) {
      const dependencyId = tableIds?.get(match[1].replace(/""/g, '"').toLowerCase());
      if (dependencyId && dependencyId !== tableId) dependencies.add(dependencyId);
    }
    const table = result.tables.find((candidate) => candidate.id === tableId);
    if (table && dependencies.size) table.dependencyIds = [...dependencies];
  }

  const knownObjects = new Map<string, string>();
  const tableNames = new Map(result.tables.map((table) => [table.id, table.name]));
  for (const column of result.columns) {
    const tableName = tableNames.get(column.tableId);
    if (tableName) knownObjects.set(`${tableName.toLowerCase()}.${column.name.toLowerCase()}`, column.id);
  }
  for (const measure of result.measures) {
    const tableName = measure.tableId ? tableNames.get(measure.tableId) : undefined;
    knownObjects.set(measure.name.toLowerCase(), measure.id);
    if (tableName) knownObjects.set(`${tableName.toLowerCase()}.${measure.name.toLowerCase()}`, measure.id);
  }
  for (const measure of result.measures) {
    const dependencies = new Set<string>();
    for (const match of measure.expression.matchAll(/(?:'([^']+)'|([\w ]+))\s*\[([^\]]+)\]/g)) {
      const tableName = (match[1] ?? match[2]).trim();
      const objectName = match[3].trim();
      const id = knownObjects.get(`${tableName.toLowerCase()}.${objectName.toLowerCase()}`);
      if (id) dependencies.add(id);
    }
    for (const match of measure.expression.matchAll(/\[([^\]]+)\]/g)) {
      const id = knownObjects.get(match[1].trim().toLowerCase());
      if (id && id !== measure.id) dependencies.add(id);
    }
    if (dependencies.size) measure.dependencyIds = [...dependencies];
  }
  return result;
}

function parseLiveReport(
  reportId: string,
  parts: Array<[string, string]>,
  result: LineageSnapshot,
) {
  const pages = new Map<string, string>();
  for (const [path, content] of parts) {
    const match = path.replace(/\\/g, "/").match(/(?:^|\/)pages\/([^/]+)\/page\.json$/i);
    if (!match) continue;
    const pageId = `page:${reportId}:${match[1]}`;
    pages.set(match[1], pageId);
    let page: Record<string, unknown> = {};
    try { page = JSON.parse(content) as Record<string, unknown>; } catch { /* malformed page will be excluded */ }
    result.reportPages.push({
      id: pageId,
      reportId,
      name: String(page.displayName ?? page.name ?? match[1]),
    });
  }

  for (const [path, content] of parts) {
    const match = path.replace(/\\/g, "/").match(/(?:^|\/)pages\/([^/]+)\/visuals\/([^/]+)\/visual\.json$/i);
    if (!match) continue;
    const pageId = pages.get(match[1]);
    if (!pageId) continue;
    const document = JSON.parse(content) as Record<string, unknown>;
    const visualInfo = (document.visual as Record<string, unknown> | undefined) ?? document;
    const references = new Map<string, SnapshotVisualReference>();
    const visit = (value: unknown) => {
      if (Array.isArray(value)) {
        value.forEach(visit);
      } else if (value && typeof value === "object") {
        for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
          if ((key.toLowerCase() === "column" || key.toLowerCase() === "measure") && child && typeof child === "object") {
            const reference = child as Record<string, unknown>;
            const objectName = reference.Property ?? reference.property ?? reference.Name ?? reference.name;
            const tableName = reference.Entity ?? reference.entity;
            if (objectName) {
              const entry: SnapshotVisualReference = {
                ...(tableName ? { tableName: String(tableName) } : {}),
                objectName: String(objectName),
                objectType: key.toLowerCase() as SnapshotVisualReference["objectType"],
              };
              references.set(`${entry.tableName ?? ""}.${entry.objectName}`, entry);
            }
          }
          visit(child);
        }
      } else if (typeof value === "string" && /^[\[{]/.test(value.trim())) {
        try { visit(JSON.parse(value)); } catch { /* non-JSON expression string */ }
      }
    };
    visit(document);
    result.visuals.push({
      id: `visual:${reportId}:${match[1]}:${match[2]}`,
      pageId,
      name: String(visualInfo.name ?? match[2]),
      type: String(visualInfo.visualType ?? "unknown"),
      references: [...references.values()],
    });
  }
}

function buildIndex(value: unknown): GraphIndex {
  snapshot = validateSnapshot(normalizeLivePayload(value));
  nodesById = new Map<string, GraphNode>();
  edgeIds = new Set<string>();
  const parentChildren = new Map<string, Set<string>>();
  const upstream = new Map<string, Set<string>>();
  const downstream = new Map<string, Set<string>>();
  const edges: GraphEdge[] = [];
  const workspaceById = new Map(snapshot.workspaces.map((workspace) => [workspace.id, workspace]));
  const itemById = new Map(snapshot.items.map((item) => [item.id, item]));
  const tableById = new Map(snapshot.tables.map((table) => [table.id, table]));
  const pageById = new Map(snapshot.reportPages.map((page) => [page.id, page]));

  const addNode = (node: GraphNode) => {
    if (nodesById.has(node.nodeId)) throw new Error(`Duplicate node id "${node.nodeId}" in snapshot.`);
    nodesById.set(node.nodeId, node);
    if (node.parentNodeId) addToMap(parentChildren, node.parentNodeId, node.nodeId);
  };

  for (const workspace of snapshot.workspaces) {
    addNode({ nodeId: workspace.id, displayName: workspace.name, entityType: "workspace" });
  }
  for (const item of snapshot.items) {
    if (!workspaceById.has(item.workspaceId)) throw new Error(`Item "${item.name}" references a missing workspace.`);
    addNode({
      nodeId: item.id,
      displayName: item.name,
      entityType: itemEntityType[item.type] ?? "unknown",
      workspaceId: item.workspaceId,
      parentNodeId: item.workspaceId,
    });
  }
  for (const table of snapshot.tables) {
    const item = itemById.get(table.itemId);
    if (!item) throw new Error(`Table "${table.name}" references missing item "${table.itemId}".`);
    addNode({
      nodeId: table.id,
      displayName: table.name,
      entityType: "table",
      workspaceId: item.workspaceId,
      parentNodeId: table.itemId,
    });
  }
  for (const column of snapshot.columns) {
    const table = tableById.get(column.tableId);
    if (!table) throw new Error(`Column "${column.name}" references missing table "${column.tableId}".`);
    const item = itemById.get(table.itemId);
    addNode({
      nodeId: column.id,
      displayName: column.name,
      entityType: "column",
      workspaceId: item?.workspaceId,
      parentNodeId: column.tableId,
      dataType: column.dataType,
    });
  }
  for (const measure of snapshot.measures) {
    const item = itemById.get(measure.itemId);
    if (!item) throw new Error(`Measure "${measure.name}" references missing item "${measure.itemId}".`);
    if (measure.tableId && !tableById.has(measure.tableId)) {
      throw new Error(`Measure "${measure.name}" references missing table "${measure.tableId}".`);
    }
    addNode({
      nodeId: measure.id,
      displayName: measure.name,
      entityType: "measure",
      workspaceId: item.workspaceId,
      parentNodeId: measure.tableId ?? measure.itemId,
      expression: measure.expression,
    });
  }
  for (const page of snapshot.reportPages) {
    const report = itemById.get(page.reportId);
    if (!report || report.type !== "Report") {
      throw new Error(`Report page "${page.name}" references missing report "${page.reportId}".`);
    }
    addNode({
      nodeId: page.id,
      displayName: page.name,
      entityType: "page",
      workspaceId: report.workspaceId,
      parentNodeId: page.reportId,
    });
  }
  for (const visual of snapshot.visuals) {
    const page = pageById.get(visual.pageId);
    if (!page) throw new Error(`Visual "${visual.name}" references missing page "${visual.pageId}".`);
    const report = itemById.get(page.reportId);
    addNode({
      nodeId: visual.id,
      displayName: visual.name,
      entityType: "visual",
      workspaceId: report?.workspaceId,
      parentNodeId: visual.pageId,
      visualType: visual.type,
    });
  }

  for (const relation of snapshot.relations) {
    addEdge(edges, relation.fromId, relation.toId, relation.kind || "dependsOn", upstream, downstream);
  }

  for (const table of snapshot.tables) {
    for (const dependencyId of table.dependencyIds ?? []) {
      addEdge(edges, dependencyId, table.id, "mQueryDependsOn", upstream, downstream);
    }
  }

  const columnKeys = new Map<string, string>();
  const measureKeys = new Map<string, string>();
  for (const column of snapshot.columns) {
    const tableName = tableById.get(column.tableId)?.name.toLowerCase();
    if (tableName) columnKeys.set(`${tableName}.${column.name.toLowerCase()}`, column.id);
  }
  for (const measure of snapshot.measures) {
    measureKeys.set(measure.name.toLowerCase(), measure.id);
    const tableName = measure.tableId ? tableById.get(measure.tableId)?.name.toLowerCase() : undefined;
    if (tableName) measureKeys.set(`${tableName}.${measure.name.toLowerCase()}`, measure.id);
  }

  for (const measure of snapshot.measures) {
    const dependencies = new Set(measure.dependencyIds ?? []);
    const qualifiedRefs = measure.expression.matchAll(/(?:'([^']+)'|([\w ]+))\s*\[([^\]]+)\]/g);
    for (const match of qualifiedRefs) {
      const key = `${(match[1] ?? match[2]).trim().toLowerCase()}.${match[3].trim().toLowerCase()}`;
      const dependencyId = columnKeys.get(key) ?? measureKeys.get(key);
      if (dependencyId) dependencies.add(dependencyId);
    }
    const measureRefs = measure.expression.matchAll(/\[([^\]]+)\]/g);
    for (const match of measureRefs) {
      const dependencyId = measureKeys.get(match[1].trim().toLowerCase());
      if (dependencyId && dependencyId !== measure.id) dependencies.add(dependencyId);
    }
    for (const dependencyId of dependencies) {
      addEdge(edges, dependencyId, measure.id, "dependsOn", upstream, downstream);
    }
  }

  const objectKeys = new Map<string, string>();
  for (const column of snapshot.columns) {
    const tableName = tableById.get(column.tableId)?.name.toLowerCase();
    if (tableName) objectKeys.set(`${tableName}.${column.name.toLowerCase()}`, column.id);
  }
  for (const measure of snapshot.measures) {
    const tableName = measure.tableId ? tableById.get(measure.tableId)?.name.toLowerCase() : undefined;
    objectKeys.set(
      `${tableName ?? ""}.${measure.name.toLowerCase()}`.replace(/^\./, ""),
      measure.id,
    );
    objectKeys.set(measure.name.toLowerCase(), measure.id);
  }
  for (const visual of snapshot.visuals) {
    for (const reference of visual.references) {
      const key = reference.tableName
        ? `${reference.tableName.toLowerCase()}.${reference.objectName.toLowerCase()}`
        : reference.objectName.toLowerCase();
      const sourceId = objectKeys.get(key);
      if (sourceId) addEdge(edges, sourceId, visual.id, "usedByVisual", upstream, downstream);
    }
  }

  const visualsByPage = new Map<string, string[]>();
  for (const visual of snapshot.visuals) {
    const pageVisuals = visualsByPage.get(visual.pageId) ?? [];
    pageVisuals.push(visual.id);
    visualsByPage.set(visual.pageId, pageVisuals);
  }
  for (const page of snapshot.reportPages) {
    for (const visualId of visualsByPage.get(page.id) ?? []) {
      addEdge(edges, visualId, page.id, "appearsOnPage", upstream, downstream);
    }
    addEdge(edges, page.id, page.reportId, "appearsInReport", upstream, downstream);
  }

  const hierarchyEdges: GraphEdge[] = [];
  for (const node of nodesById.values()) {
    if (node.parentNodeId) {
      hierarchyEdges.push({
        edgeId: `${node.parentNodeId}__contains__${node.nodeId}`,
        fromNodeId: node.parentNodeId,
        toNodeId: node.nodeId,
        edgeType: "hierarchy",
      });
    }
  }

  elementNodes = [...nodesById.values()]
    .filter((node) => node.entityType !== "workspace")
    .sort((a, b) => a.displayName.localeCompare(b.displayName) || a.entityType.localeCompare(b.entityType));

  return {
    nodes: [...nodesById.values()],
    edges: [...edges, ...hierarchyEdges],
    upstreamMap: toRecord(upstream),
    downstreamMap: toRecord(downstream),
    parentChildrenMap: toRecord(parentChildren),
  };
}

function trace(nodeId: string) {
  if (!index || !nodesById.has(nodeId)) throw new Error("Load a snapshot and select a valid node before tracing.");
  const getUpstream = (id: string) => index?.upstreamMap[id] ?? [];
  const getDownstream = (id: string) => index?.downstreamMap[id] ?? [];
  const getChildren = (id: string) => index?.parentChildrenMap[id] ?? [];
  const depths = new Map<string, number>([[nodeId, 0]]);
  const queue = [nodeId];
  let queueIndex = 0;

  while (queueIndex < queue.length) {
    const current = queue[queueIndex++];
    const currentDepth = depths.get(current) ?? 0;
    const node = nodesById.get(current);
    const next = new Set(getDownstream(current));

    // Expand containment only from an inspected item/table or a granular field.
    if (node?.entityType === "workspace" || node?.entityType === "report" ||
      node?.entityType === "page" || node?.entityType === "unknown" || node?.entityType === "lakehouse" ||
      node?.entityType === "warehouse" || node?.entityType === "dataflow" ||
      node?.entityType === "semantic_model" || node?.entityType === "table") {
      getChildren(current).forEach((child) => next.add(child));
    }

    // Report visuals are downstream of their fields and the containing page/report.
    if (node?.entityType === "visual" || node?.entityType === "page") {
      if (node.parentNodeId) next.add(node.parentNodeId);
    }

    for (const neighbor of next) {
      if (depths.has(neighbor)) continue;
      depths.set(neighbor, currentDepth + 1);
      queue.push(neighbor);
    }
  }

  const upstreamDepths = new Map<string, number>([[nodeId, 0]]);
  const upstreamQueue = [nodeId];
  let upstreamQueueIndex = 0;
  while (upstreamQueueIndex < upstreamQueue.length) {
    const current = upstreamQueue[upstreamQueueIndex++];
    const currentDepth = upstreamDepths.get(current) ?? 0;
    const node = nodesById.get(current);
    const previous = new Set(getUpstream(current));
    if (node?.parentNodeId) previous.add(node.parentNodeId);
    for (const neighbor of previous) {
      if (upstreamDepths.has(neighbor)) continue;
      upstreamDepths.set(neighbor, currentDepth + 1);
      upstreamQueue.push(neighbor);
    }
  }

  return {
    downstreamDepths: Object.fromEntries(depths),
    upstreamDepths: Object.fromEntries(upstreamDepths),
  };
}

self.onmessage = (event: MessageEvent<WorkerRequest>) => {
  const request = event.data;
  try {
    switch (request.type) {
      case "load": {
        const parsed: unknown = JSON.parse(request.json);
        index = buildIndex(parsed);
        self.postMessage({
          id: request.id,
          type: "loaded",
          index,
          schemaVersion: SNAPSHOT_SCHEMA_VERSION,
          summary: {
            workspaces: snapshot?.workspaces.length ?? 0,
            items: snapshot?.items.length ?? 0,
            tables: snapshot?.tables.length ?? 0,
            columns: snapshot?.columns.length ?? 0,
            measures: snapshot?.measures.length ?? 0,
            pages: snapshot?.reportPages.length ?? 0,
            visuals: snapshot?.visuals.length ?? 0,
          },
        });
        break;
      }
      case "search": {
        if (!index) throw new Error("Load a snapshot before searching.");
        const query = request.query.trim().toLowerCase();
        const results = query
          ? index.nodes
              .filter((node) => `${node.displayName} ${node.nodeId} ${node.entityType}`.toLowerCase().includes(query))
              .slice(0, 60)
          : [];
        self.postMessage({ id: request.id, type: "searchResults", results });
        break;
      }
      case "elements": {
        if (!index) throw new Error("Load a snapshot before browsing elements.");
        const query = request.query.trim().toLowerCase();
        const matching = query
          ? elementNodes.filter((node) =>
              `${node.displayName} ${node.nodeId} ${node.entityType} ${node.workspaceId ?? ""}`.toLowerCase().includes(query),
            )
          : elementNodes;
        const offset = Math.max(0, request.offset);
        const limit = Math.max(1, Math.min(request.limit, 100));
        self.postMessage({
          id: request.id,
          type: "elements",
          results: matching.slice(offset, offset + limit),
          total: matching.length,
        });
        break;
      }
      case "trace":
        self.postMessage({ id: request.id, type: "traceResult", result: trace(request.nodeId) });
        break;
    }
  } catch (error) {
    self.postMessage({
      id: request.id,
      type: "error",
      message: error instanceof Error ? error.message : "Could not process the snapshot.",
    });
  }
};
