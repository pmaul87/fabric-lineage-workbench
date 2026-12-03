export const SNAPSHOT_SCHEMA_VERSION = "1.0";

export type FabricItemType =
  | "Lakehouse"
  | "Warehouse"
  | "Dataflow"
  | "SemanticModel"
  | "Report"
  | "Notebook"
  | "Pipeline"
  | "Other";

export interface SnapshotWorkspace {
  id: string;
  name: string;
}

export interface SnapshotItem {
  id: string;
  workspaceId: string;
  name: string;
  type: FabricItemType;
}

export interface SnapshotRelation {
  id: string;
  fromId: string;
  toId: string;
  kind: string;
}

export interface SnapshotTable {
  id: string;
  itemId: string;
  name: string;
  schemaName?: string;
  dependencyIds?: string[];
}

export interface SnapshotColumn {
  id: string;
  tableId: string;
  name: string;
  dataType?: string;
}

export interface SnapshotMeasure {
  id: string;
  itemId: string;
  tableId?: string;
  name: string;
  expression: string;
  dependencyIds?: string[];
}

export interface SnapshotReportPage {
  id: string;
  reportId: string;
  name: string;
}

export interface SnapshotVisualReference {
  tableName?: string;
  objectName: string;
  objectType: "column" | "measure" | "unknown";
}

export interface SnapshotVisual {
  id: string;
  pageId: string;
  name: string;
  type: string;
  references: SnapshotVisualReference[];
}

export interface LineageSnapshot {
  schemaVersion: typeof SNAPSHOT_SCHEMA_VERSION;
  generatedAt: string;
  workspaces: SnapshotWorkspace[];
  items: SnapshotItem[];
  relations: SnapshotRelation[];
  tables: SnapshotTable[];
  columns: SnapshotColumn[];
  measures: SnapshotMeasure[];
  reportPages: SnapshotReportPage[];
  visuals: SnapshotVisual[];
}

export interface GraphNode {
  nodeId: string;
  displayName: string;
  entityType:
    | "workspace"
    | "report"
    | "page"
    | "visual"
    | "semantic_model"
    | "table"
    | "column"
    | "measure"
    | "dataflow"
    | "notebook"
    | "lakehouse"
    | "warehouse"
    | "unknown";
  workspaceId?: string;
  parentNodeId?: string;
  dataType?: string;
  expression?: string;
  visualType?: string;
}

export interface GraphEdge {
  edgeId: string;
  fromNodeId: string;
  toNodeId: string;
  edgeType: string;
}

export interface GraphIndex {
  nodes: GraphNode[];
  edges: GraphEdge[];
  upstreamMap: Record<string, string[]>;
  downstreamMap: Record<string, string[]>;
  parentChildrenMap: Record<string, string[]>;
}

export function validateSnapshot(input: unknown): LineageSnapshot {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new Error("The selected file must contain a JSON object.");
  }

  const snapshot = input as Partial<LineageSnapshot>;
  if (snapshot.schemaVersion !== SNAPSHOT_SCHEMA_VERSION) {
    throw new Error(
      `Unsupported snapshot schemaVersion "${String(snapshot.schemaVersion)}". This app supports "${SNAPSHOT_SCHEMA_VERSION}".`,
    );
  }

  const arrays: Array<keyof LineageSnapshot> = [
    "workspaces",
    "items",
    "relations",
    "tables",
    "columns",
    "measures",
    "reportPages",
    "visuals",
  ];
  for (const key of arrays) {
    if (!Array.isArray(snapshot[key])) {
      throw new Error(`Snapshot field "${key}" must be an array.`);
    }
  }

  if (typeof snapshot.generatedAt !== "string") {
    throw new Error('Snapshot field "generatedAt" must be an ISO timestamp string.');
  }
  return snapshot as LineageSnapshot;
}
