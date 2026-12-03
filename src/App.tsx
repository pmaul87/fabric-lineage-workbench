import { useCallback, useEffect, useMemo, useRef, useState, type DragEvent } from "react";
import {
  Button,
  Input,
  Spinner,
  Switch,
  Tooltip,
} from "@fluentui/react-components";
import {
  ArrowUploadRegular,
  CloudArrowDownRegular,
  SearchRegular,
  SettingsRegular,
} from "@fluentui/react-icons";
import { LineageGraphView, type LineageViewerEdge, type LineageViewerNode } from "./components/LineageGraphView";
import sampleSnapshotText from "./data/sampleSnapshot.json?raw";
import {
  connectToFabric,
  initializeFabricAuth,
  loadRelatedEntities,
  previewRelatedEntities,
  type CatalogEntry,
} from "./services/fabricLive";
import type { GraphIndex, GraphNode } from "./types/snapshot";

interface WorkerReply {
  id: number;
  type: string;
  message?: string;
  index?: GraphIndex;
  results?: GraphNode[];
  total?: number;
  result?: {
    downstreamDepths: Record<string, number>;
    upstreamDepths: Record<string, number>;
  };
  summary?: Record<string, number>;
}

type PendingReply = (reply: WorkerReply) => void;

const ASSET_LEVELS = ["Items", "Tables", "Columns", "Measures", "Report Pages", "Report Visuals"] as const;
const DEFAULT_OVERVIEW_LIMIT = 320;
const DEEP_TRACE_LIMIT = 180;
const ELEMENTS_PAGE_SIZE = 50;
const CONFIG_KEY = "fabric-lineage-explorer-msal";
const TRACE_NODE_LEVELS = ["visual", "measure", "column", "page", "table", "report", "semantic_model", "lakehouse", "warehouse", "dataflow", "notebook", "unknown", "workspace"] as const;

function isItemNode(node: GraphNode) {
  return ["report", "semantic_model", "lakehouse", "warehouse", "dataflow", "notebook", "unknown"].includes(node.entityType);
}

function getLevel(node: GraphNode): (typeof ASSET_LEVELS)[number] | undefined {
  if (isItemNode(node)) return "Items";
  if (node.entityType === "table") return "Tables";
  if (node.entityType === "column") return "Columns";
  if (node.entityType === "measure") return "Measures";
  if (node.entityType === "page") return "Report Pages";
  if (node.entityType === "visual") return "Report Visuals";
  return undefined;
}

function limitTraceNodes(
  candidates: GraphNode[],
  selectedNodeId: string,
  depthByNodeId: Map<string, number>,
  limit: number,
): GraphNode[] {
  if (candidates.length <= limit) return candidates;

  const buckets = new Map<string, GraphNode[]>();
  for (const entityType of TRACE_NODE_LEVELS) buckets.set(entityType, []);
  for (const node of candidates) {
    if (node.nodeId === selectedNodeId) continue;
    const bucket = buckets.get(node.entityType) ?? [];
    bucket.push(node);
    buckets.set(node.entityType, bucket);
  }
  for (const bucket of buckets.values()) {
    bucket.sort((a, b) =>
      (depthByNodeId.get(a.nodeId) ?? Number.MAX_SAFE_INTEGER) -
      (depthByNodeId.get(b.nodeId) ?? Number.MAX_SAFE_INTEGER),
    );
  }

  const selectedNode = candidates.find((node) => node.nodeId === selectedNodeId);
  const result = selectedNode ? [selectedNode] : [];
  let depth = 0;
  while (result.length < limit) {
    let addedAtDepth = false;
    for (const entityType of TRACE_NODE_LEVELS) {
      const node = buckets.get(entityType)?.[depth];
      if (node && result.length < limit) {
        result.push(node);
        addedAtDepth = true;
      }
    }
    if (!addedAtDepth) break;
    depth += 1;
  }
  return result;
}

function App() {
  const workerRef = useRef<Worker>();
  const sequenceRef = useRef(0);
  const elementSearchSequence = useRef(0);
  const pendingRef = useRef(new Map<number, PendingReply>());
  const fileInputRef = useRef<HTMLInputElement>(null);
  const [index, setIndex] = useState<GraphIndex>();
  const [selectedNodeId, setSelectedNodeId] = useState("");
  const [trace, setTrace] = useState<WorkerReply["result"]>();
  const [searchText, setSearchText] = useState("");
  const [searchResults, setSearchResults] = useState<GraphNode[]>([]);
  const [impactSearch, setImpactSearch] = useState("");
  const [elementSearch, setElementSearch] = useState("");
  const [elementOffset, setElementOffset] = useState(0);
  const [elementResults, setElementResults] = useState<GraphNode[]>([]);
  const [elementTotal, setElementTotal] = useState(0);
  const [elementsBusy, setElementsBusy] = useState(false);
  const [deepTrace, setDeepTrace] = useState(false);
  const [focusOnly, setFocusOnly] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [clientId, setClientId] = useState("");
  const [tenantId, setTenantId] = useState("");
  const [authReady, setAuthReady] = useState(false);
  const [catalogEntries, setCatalogEntries] = useState<CatalogEntry[]>([]);
  const [catalogQuery, setCatalogQuery] = useState("");
  const [selectedCatalogId, setSelectedCatalogId] = useState("");
  const [relatedCount, setRelatedCount] = useState<number | null>(null);
  const [relatedCountPartial, setRelatedCountPartial] = useState(false);
  const [relatedPreviewUnavailable, setRelatedPreviewUnavailable] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [liveWarnings, setLiveWarnings] = useState<string[]>([]);
  const [sourceName, setSourceName] = useState("Built-in sample");
  const [dragging, setDragging] = useState(false);

  useEffect(() => {
    const worker = new Worker(new URL("./workers/lineage.worker.ts", import.meta.url), { type: "module" });
    workerRef.current = worker;
    worker.onmessage = (event: MessageEvent<WorkerReply>) => {
      const callback = pendingRef.current.get(event.data.id);
      if (callback) {
        pendingRef.current.delete(event.data.id);
        callback(event.data);
      }
    };
    worker.onerror = (event) => {
      setError(event.message || "The local processing worker stopped unexpectedly.");
      setBusy(false);
    };
    const savedConfig = localStorage.getItem(CONFIG_KEY);
    if (savedConfig) {
      try {
        const config = JSON.parse(savedConfig) as { clientId?: string; tenantId?: string };
        setClientId(config.clientId ?? "");
        setTenantId(config.tenantId ?? "");
      } catch {
        localStorage.removeItem(CONFIG_KEY);
      }
    }

    return () => worker.terminate();
  }, []);

  useEffect(() => {
    let active = true;
    setAuthReady(false);
    if (!clientId.trim() || !tenantId.trim()) return () => { active = false; };

    const timer = window.setTimeout(() => {
      void initializeFabricAuth(clientId, tenantId)
        .then(() => {
          if (active) {
            setAuthReady(true);
            setError("");
          }
        })
        .catch((authError) => {
          if (active) {
            setError(authError instanceof Error ? authError.message : "Could not initialize browser sign-in.");
          }
        });
    }, 250);

    return () => {
      active = false;
      window.clearTimeout(timer);
    };
  }, [clientId, tenantId]);

  const requestWorker = useCallback((message: Record<string, unknown>) => {
    const worker = workerRef.current;
    if (!worker) return Promise.reject(new Error("Local processing worker is not ready."));
    const id = ++sequenceRef.current;
    return new Promise<WorkerReply>((resolve, reject) => {
      pendingRef.current.set(id, (reply) => {
        if (reply.type === "error") reject(new Error(reply.message ?? "Local processing failed."));
        else resolve(reply);
      });
      worker.postMessage({ ...message, id });
    });
  }, []);

  const loadSnapshot = useCallback(async (json: string, name: string): Promise<Record<string, number> | undefined> => {
    setBusy(true);
    setError("");
    setNotice("");
    setLiveWarnings([]);
    try {
      const reply = await requestWorker({ type: "load", json });
      if (!reply.index) throw new Error("The worker did not return a graph index.");
      setIndex(reply.index);
      setSelectedNodeId("");
      setTrace(undefined);
      setDeepTrace(false);
      setFocusOnly(false);
      setSearchResults([]);
      setSearchText("");
      setElementSearch("");
      setElementOffset(0);
      setElementResults([]);
      setElementTotal(0);
      setSourceName(name);
      const counts = reply.summary ?? {};
      setNotice(
        `Loaded ${counts.items ?? 0} items, ${counts.tables ?? 0} tables, ${counts.columns ?? 0} columns, ${counts.measures ?? 0} measures and ${counts.visuals ?? 0} visuals.`,
      );
      return counts;
    } catch (loadError) {
      setError(loadError instanceof Error ? loadError.message : "Could not load this snapshot.");
      return undefined;
    } finally {
      setBusy(false);
    }
  }, [requestWorker]);

  useEffect(() => {
    void loadSnapshot(sampleSnapshotText, "Built-in sample");
  }, [loadSnapshot]);

  useEffect(() => {
    const sequence = ++elementSearchSequence.current;
    if (!index) {
      setElementResults([]);
      setElementTotal(0);
      setElementsBusy(false);
      return;
    }

    const timeout = window.setTimeout(async () => {
      setElementsBusy(true);
      try {
        const reply = await requestWorker({
          type: "elements",
          query: elementSearch,
          offset: elementOffset,
          limit: ELEMENTS_PAGE_SIZE,
        });
        if (sequence !== elementSearchSequence.current) return;
        setElementResults(reply.results ?? []);
        setElementTotal(reply.total ?? 0);
      } catch (listError) {
        if (sequence === elementSearchSequence.current) {
          setError(listError instanceof Error ? listError.message : "Could not load the elements list.");
        }
      } finally {
        if (sequence === elementSearchSequence.current) setElementsBusy(false);
      }
    }, 100);
    return () => {
      window.clearTimeout(timeout);
      elementSearchSequence.current += 1;
    };
  }, [elementOffset, elementSearch, index, requestWorker]);

  useEffect(() => {
    const timeout = window.setTimeout(async () => {
      if (!searchText.trim() || !index) {
        setSearchResults([]);
        return;
      }
      try {
        const reply = await requestWorker({ type: "search", query: searchText });
        setSearchResults(reply.results ?? []);
      } catch (searchError) {
        setError(searchError instanceof Error ? searchError.message : "Search failed.");
      }
    }, 140);
    return () => window.clearTimeout(timeout);
  }, [searchText, index, requestWorker]);

  const selectNode = useCallback(async (nodeId: string, revealFine = false) => {
    setSelectedNodeId(nodeId);
    setSearchResults([]);
    setError("");
    try {
      const reply = await requestWorker({ type: "trace", nodeId });
      setTrace(reply.result);
      if (revealFine) setDeepTrace(true);
    } catch (traceError) {
      setError(traceError instanceof Error ? traceError.message : "Could not trace this asset.");
    }
  }, [requestWorker]);

  const nodeById = useMemo(() => new Map((index?.nodes ?? []).map((node) => [node.nodeId, node])), [index]);
  const selectedNode = selectedNodeId ? nodeById.get(selectedNodeId) : undefined;
  const downstreamAssets = useMemo(() => {
    if (!index || !trace) return [];
    return Object.entries(trace.downstreamDepths)
      .filter(([id, depth]) => id !== selectedNodeId && depth > 0 && nodeById.has(id))
      .map(([id, depth]) => ({ node: nodeById.get(id)!, depth }))
      .filter(({ node }) => !!getLevel(node))
      .sort((a, b) => a.depth - b.depth || a.node.displayName.localeCompare(b.node.displayName));
  }, [index, nodeById, selectedNodeId, trace]);
  const counts = useMemo(() => {
    const result = Object.fromEntries(ASSET_LEVELS.map((level) => [level, 0])) as Record<(typeof ASSET_LEVELS)[number], number>;
    downstreamAssets.forEach(({ node }) => {
      const level = getLevel(node);
      if (level) result[level] += 1;
    });
    return result;
  }, [downstreamAssets]);
  const crossWorkspaceCount = useMemo(() => {
    if (!selectedNode) return 0;
    const rootWorkspace = selectedNode.workspaceId;
    return new Set(
      downstreamAssets
        .map(({ node }) => node.workspaceId)
        .filter((workspaceId): workspaceId is string => !!workspaceId && workspaceId !== rootWorkspace),
    ).size;
  }, [downstreamAssets, selectedNode]);

  const visibleNodes = useMemo(() => {
    if (!index) return [];
    let candidates: GraphNode[];
    if (focusOnly) {
      if (!trace) return [];
      const ids = new Set([
        ...Object.keys(trace.downstreamDepths),
        ...Object.keys(trace.upstreamDepths),
      ]);
      candidates = index.nodes.filter((node) => ids.has(node.nodeId));
    } else if (deepTrace) {
      if (trace) {
        const ids = new Set([
          ...Object.keys(trace.downstreamDepths),
          ...Object.keys(trace.upstreamDepths),
        ]);
        candidates = index.nodes.filter((node) => ids.has(node.nodeId));
      } else {
        candidates = index.nodes;
      }
    } else {
      candidates = index.nodes.filter((node) =>
        node.entityType === "workspace" || isItemNode(node) || node.entityType === "table",
      );
    }

    const limit = deepTrace ? DEEP_TRACE_LIMIT : DEFAULT_OVERVIEW_LIMIT;
    const depthMap = new Map<string, number>();
    Object.entries(trace?.downstreamDepths ?? {}).forEach(([id, depth]) => depthMap.set(id, depth));
    Object.entries(trace?.upstreamDepths ?? {}).forEach(([id, depth]) => {
      depthMap.set(id, Math.min(depthMap.get(id) ?? Number.MAX_SAFE_INTEGER, depth));
    });
    return deepTrace
      ? limitTraceNodes(candidates, selectedNodeId, depthMap, limit)
      : candidates.length <= limit
        ? candidates
        : [...candidates]
          .sort((a, b) => {
            if (a.nodeId === selectedNodeId) return -1;
            if (b.nodeId === selectedNodeId) return 1;
            return (depthMap.get(a.nodeId) ?? Number.MAX_SAFE_INTEGER) -
              (depthMap.get(b.nodeId) ?? Number.MAX_SAFE_INTEGER);
          })
          .slice(0, limit);
  }, [deepTrace, focusOnly, index, selectedNodeId, trace]);

  const visibleIds = useMemo(() => new Set(visibleNodes.map((node) => node.nodeId)), [visibleNodes]);
  const graphNodes = useMemo(
    () => visibleNodes.map((node) => ({
      ...node,
      entityType: node.entityType === "workspace" ? "workspace" : node.entityType,
    })) as LineageViewerNode[],
    [visibleNodes],
  );
  const graphEdges = useMemo(
    () => (index?.edges ?? [])
      .filter((edge) => visibleIds.has(edge.fromNodeId) && visibleIds.has(edge.toNodeId))
      .slice(0, 1200) as LineageViewerEdge[],
    [index, visibleIds],
  );
  const depthByNodeId = useMemo(() => {
    const depths = new Map<string, number>();
    Object.entries(trace?.downstreamDepths ?? {}).forEach(([id, depth]) => depths.set(id, depth));
    Object.entries(trace?.upstreamDepths ?? {}).forEach(([id, depth]) => {
      depths.set(id, Math.min(depths.get(id) ?? Number.MAX_SAFE_INTEGER, depth));
    });
    return depths;
  }, [trace]);
  const highlightedNodeIds = useMemo(
    () => new Set([
      ...Object.keys(trace?.downstreamDepths ?? {}),
      ...Object.keys(trace?.upstreamDepths ?? {}),
    ]),
    [trace],
  );
  const highlightedEdgeIds = useMemo(() => {
    if (!index) return new Set<string>();
    return new Set(index.edges
      .filter((edge) => highlightedNodeIds.has(edge.fromNodeId) && highlightedNodeIds.has(edge.toNodeId))
      .map((edge) => edge.edgeId));
  }, [highlightedNodeIds, index]);
  const filteredImpacts = useMemo(() => {
    const query = impactSearch.trim().toLowerCase();
    return downstreamAssets.filter(({ node }) =>
      !query || `${node.displayName} ${node.entityType} ${node.nodeId}`.toLowerCase().includes(query),
    );
  }, [downstreamAssets, impactSearch]);

  const handleFile = async (file?: File) => {
    if (!file) return;
    if (!file.name.toLowerCase().endsWith(".json")) {
      setError("Choose a .json snapshot file.");
      return;
    }
    try {
      await loadSnapshot(await file.text(), file.name);
    } catch {
      setError(`Could not read ${file.name}. Make sure it is a valid UTF-8 JSON file.`);
    }
  };

  const handleLiveConnect = async () => {
    setBusy(true);
    setError("");
    setNotice("");
    localStorage.setItem(CONFIG_KEY, JSON.stringify({ clientId, tenantId }));
    try {
      const entries = await connectToFabric(clientId, tenantId);
      setCatalogEntries(entries);
      setCatalogQuery("");
      setSelectedCatalogId("");
      setRelatedCount(null);
      setRelatedCountPartial(false);
      setRelatedPreviewUnavailable(false);
      setNotice(`Catalog ready: ${entries.length} items. Choose one to preview its related assets.`);
    } catch (liveError) {
      setError(liveError instanceof Error ? liveError.message : "Live Fabric connection failed.");
    } finally {
      setBusy(false);
    }
  };

  const handleCatalogSelection = async (entry: CatalogEntry) => {
    setSelectedCatalogId(entry.id);
    setRelatedCount(null);
    setRelatedCountPartial(false);
    setRelatedPreviewUnavailable(false);
    setError("");
    setBusy(true);
    try {
      const preview = await previewRelatedEntities(entry.id);
      setRelatedCount(preview.count);
      setRelatedCountPartial(preview.warnings.length > 0);
      setRelatedPreviewUnavailable(preview.count === null);
      if (preview.warnings.length) {
        setNotice(`Some related assets could not be checked: ${preview.warnings.join(" ")}`);
      } else {
        setNotice("");
      }
    } catch (previewError) {
      setError(previewError instanceof Error ? previewError.message : "Could not check related assets.");
    } finally {
      setBusy(false);
    }
  };

  const handleLoadRelatedEntities = async () => {
    if (!selectedCatalogId) return;
    setBusy(true);
    setError("");
    try {
      const live = await loadRelatedEntities(selectedCatalogId);
      const counts = await loadSnapshot(live.json, "Live Fabric API");
      if (!counts) return;
      setSettingsOpen(false);
      const detailCounts = counts
        ? `${counts.tables ?? 0} tables, ${counts.columns ?? 0} columns, ${counts.measures ?? 0} measures, ${counts.pages ?? 0} pages and ${counts.visuals ?? 0} visuals`
        : "details could not be indexed";
      if (live.warnings.length) {
        setNotice(`Loaded ${live.relatedCount + 1} items; found ${detailCounts}. Some item definitions were unavailable. See the warning details below.`);
        console.warn("Live Fabric snapshot warnings:", live.warnings);
      } else {
        setNotice(`Loaded ${live.relatedCount + 1} items; found ${detailCounts}.`);
      }
      if (live.warnings.length) setLiveWarnings(live.warnings);
    } catch (loadError) {
      setError(loadError instanceof Error ? loadError.message : "Could not load related assets.");
    } finally {
      setBusy(false);
    }
  };

  const catalogMatches = useMemo(() => {
    const query = catalogQuery.trim().toLowerCase();
    return catalogEntries.filter((entry) =>
      !query || `${entry.name} ${entry.type} ${entry.workspaceName}`.toLowerCase().includes(query),
    );
  }, [catalogEntries, catalogQuery]);
  const filteredCatalogEntries = useMemo(() => {
    return catalogMatches.slice(0, 60);
  }, [catalogMatches]);
  const selectedCatalogEntry = useMemo(
    () => catalogEntries.find((entry) => entry.id === selectedCatalogId),
    [catalogEntries, selectedCatalogId],
  );

  const copyImpactSummary = async () => {
    if (!selectedNode) return;
    const lines = [
      `# Blast radius: ${selectedNode.displayName}`,
      "",
      `- Selected asset: \`${selectedNode.entityType}\` in workspace \`${selectedNode.workspaceId ?? "unknown"}\``,
      ...ASSET_LEVELS.map((level) => `- ${level}: ${counts[level]}`),
      `- Cross-workspace impact: ${crossWorkspaceCount} workspace(s)`,
      "",
      "## Downstream assets",
      ...downstreamAssets.slice(0, 100).map(({ node, depth }) =>
        `- Hop ${depth}: ${node.displayName} (${node.entityType}, ${node.workspaceId ?? "unknown workspace"})`,
      ),
    ];
    await navigator.clipboard.writeText(lines.join("\n"));
    setNotice("Markdown impact summary copied to clipboard.");
  };

  const handleDrop = (event: DragEvent) => {
    event.preventDefault();
    setDragging(false);
    void handleFile(event.dataTransfer.files[0]);
  };

  return (
    <main
      className="app-shell"
      onDragOver={(event) => { event.preventDefault(); setDragging(true); }}
      onDragLeave={(event) => {
        if (event.currentTarget === event.target) setDragging(false);
      }}
      onDrop={handleDrop}
    >
      <header className="topbar">
        <div className="brand">
          <div className="brand-mark">FB</div>
          <div>
            <h1>Fabric Blast Radius &amp; Lineage Explorer</h1>
            <p>Client-side lineage analysis · {sourceName}</p>
          </div>
        </div>
        <div className="top-actions">
          <Button icon={<ArrowUploadRegular />} onClick={() => fileInputRef.current?.click()}>
            Open snapshot
          </Button>
          <Button icon={<SettingsRegular />} appearance="subtle" onClick={() => setSettingsOpen(true)}>
            Live connection
          </Button>
          <input
            ref={fileInputRef}
            className="visually-hidden"
            type="file"
            accept=".json,application/json"
            onChange={(event) => void handleFile(event.target.files?.[0])}
          />
        </div>
      </header>

      <section className="toolbar">
        <div className="search-wrap">
          <SearchRegular className="search-icon" />
          <Input
            aria-label="Search all lineage assets"
            value={searchText}
            onChange={(_, data) => setSearchText(data.value)}
            placeholder="Search items, tables, columns, measures, visuals…"
            className="search-input"
          />
          {searchResults.length > 0 && (
            <div className="search-results">
              {searchResults.map((node) => (
                <button
                  type="button"
                  key={node.nodeId}
                  onClick={() => {
                    setSearchText(node.displayName);
                    void selectNode(node.nodeId, true);
                  }}
                >
                  <span>{node.displayName}</span>
                  <small>{node.entityType} · {node.workspaceId ?? "workspace not set"}</small>
                </button>
              ))}
            </div>
          )}
        </div>
        <div className="toolbar-toggles">
          <Tooltip content="Show fine-grained columns, measures, pages and visuals; select an asset to focus its trace" relationship="label">
            <Button
              appearance={deepTrace ? "primary" : "secondary"}
              disabled={!index}
              onClick={() => setDeepTrace((enabled) => !enabled)}
            >
              Deep Trace Mode
            </Button>
          </Tooltip>
          <Switch
            checked={focusOnly}
            disabled={!selectedNode}
            label="Focus Subgraph Only"
            onChange={(_, data) => setFocusOnly(data.checked)}
          />
        </div>
      </section>

      {(error || notice || busy) && (
        <div className={`status-line ${error ? "status-error" : ""}`} role={error ? "alert" : "status"}>
          {busy && <Spinner size="tiny" />}
          <span>{error || notice || "Processing snapshot locally…"}</span>
          {error && <Button size="small" appearance="subtle" onClick={() => setError("")}>Dismiss</Button>}
        </div>
      )}
          {liveWarnings.length > 0 && (
            <div className="live-warning-list" role="status" aria-label="Fabric definition warnings">
              <strong>Some lineage details were not returned by Fabric:</strong>
              <ul>{liveWarnings.map((warning) => <li key={warning}>{warning}</li>)}</ul>
            </div>
          )}

      <section className="workspace">
        <div className={`canvas-panel ${dragging ? "canvas-drop-active" : ""}`}>
          {dragging && <div className="drop-overlay">Drop a lineage-snapshot.json file</div>}
          {!index ? (
            <div className="canvas-loading"><Spinner label="Preparing local graph…" /></div>
          ) : (
            <>
              <div className="canvas-hint">
                {deepTrace
                  ? trace
                    ? "Deep Trace shows a balanced sample of assets related to the selected node."
                    : "Deep Trace shows a balanced sample from the full snapshot. Select an asset to focus on its upstream and downstream lineage."
                  : "Overview renders workspaces, items and tables. Select an asset or search for a field to inspect its impact."}
                {visibleNodes.length >= (deepTrace ? DEEP_TRACE_LIMIT : DEFAULT_OVERVIEW_LIMIT) &&
                  <strong> Canvas limited to {visibleNodes.length} nodes; refine the selection to see more detail.</strong>}
              </div>
              <LineageGraphView
                nodes={graphNodes}
                edges={graphEdges}
                focusNodeId={selectedNodeId || undefined}
                depthByNodeId={depthByNodeId}
                highlightedNodeIds={highlightedNodeIds}
                highlightedEdgeIds={highlightedEdgeIds}
                onNodeClick={(nodeId) => void selectNode(nodeId)}
              />
            </>
          )}
        </div>

        <aside className="inspector">
          <div className="inspector-heading">
            <div>
              <span className="eyebrow">{selectedNode ? "ASSET DETAILS" : "ELEMENTS"}</span>
              <h2>{selectedNode?.displayName ?? "Browse elements"}</h2>
              {selectedNode && <p>{selectedNode.entityType} · {selectedNode.workspaceId ?? "workspace unavailable"}</p>}
            </div>
            <Button
              appearance="subtle"
              icon={<CloudArrowDownRegular />}
              disabled={!selectedNode}
              onClick={() => void copyImpactSummary()}
              title="Copy Markdown Impact Summary"
            >
              Copy Markdown
            </Button>
          </div>
          {selectedNode ? (
            <>
              <div className="impact-summary">
                {ASSET_LEVELS.map((level) => (
                  <div className="impact-card" key={level}>
                    <strong>{counts[level]}</strong>
                    <span>{level}</span>
                  </div>
                ))}
                <div className="impact-card cross-workspace">
                  <strong>{crossWorkspaceCount}</strong>
                  <span>Cross-workspace</span>
                </div>
              </div>
              <div className="impact-list-heading">
                <h3>Impacted downstream assets</h3>
                <span>{filteredImpacts.length}</span>
              </div>
              <Input
                aria-label="Filter impacted assets"
                value={impactSearch}
                onChange={(_, data) => setImpactSearch(data.value)}
                placeholder="Filter impact list"
                size="small"
              />
              <div className="impact-list">
                {filteredImpacts.length ? filteredImpacts.map(({ node, depth }) => (
                  <button
                    type="button"
                    className="impact-row"
                    key={node.nodeId}
                    onClick={() => {
                      setDeepTrace(true);
                      setFocusOnly(true);
                      void selectNode(node.nodeId);
                    }}
                  >
                    <span className="impact-depth">Hop {depth}</span>
                    <span className="impact-name">{node.displayName}</span>
                    <small>{node.entityType} · {node.workspaceId ?? "unknown workspace"}</small>
                  </button>
                )) : <p className="empty-list">No downstream assets match this filter.</p>}
              </div>
              <Button
                appearance="subtle"
                onClick={() => {
                  setSelectedNodeId("");
                  setTrace(undefined);
                  setDeepTrace(false);
                  setFocusOnly(false);
                }}
              >
                Browse all elements
              </Button>
            </>
          ) : (
            <div className="elements-browser">
              <div className="impact-list-heading">
                <h3>Elements</h3>
                <span>{elementTotal} total</span>
              </div>
              <Input
                aria-label="Search elements list"
                value={elementSearch}
                onChange={(_, data) => {
                  setElementSearch(data.value);
                  setElementOffset(0);
                }}
                placeholder="Filter by name, type, or workspace"
                size="small"
              />
              <div className="impact-list elements-list">
                {elementResults.map((node) => (
                  <button
                    type="button"
                    className="impact-row"
                    key={node.nodeId}
                    onClick={() => void selectNode(node.nodeId, true)}
                  >
                    <span className="element-type">{node.entityType.replace(/_/g, " ")}</span>
                    <span className="impact-name">{node.displayName}</span>
                    <small>
                      {node.parentNodeId ? `In ${nodeById.get(node.parentNodeId)?.displayName ?? "unknown parent"} · ` : ""}
                      {node.workspaceId ?? "workspace unavailable"}
                    </small>
                  </button>
                ))}
                {elementsBusy && <Spinner label="Loading elements…" size="tiny" />}
                {!elementsBusy && elementResults.length === 0 &&
                  <p className="empty-list">No elements match this filter.</p>}
              </div>
              <div className="elements-footer">
                <span>
                  Showing {elementTotal ? elementOffset + 1 : 0}–{Math.min(elementOffset + ELEMENTS_PAGE_SIZE, elementTotal)} of {elementTotal}
                </span>
                <div>
                  <Button
                    appearance="subtle"
                    size="small"
                    disabled={elementsBusy || elementOffset === 0}
                    onClick={() => setElementOffset((offset) => Math.max(0, offset - ELEMENTS_PAGE_SIZE))}
                  >
                    Previous
                  </Button>
                  <Button
                    appearance="subtle"
                    size="small"
                    disabled={elementsBusy || elementOffset + ELEMENTS_PAGE_SIZE >= elementTotal}
                    onClick={() => setElementOffset((offset) => offset + ELEMENTS_PAGE_SIZE)}
                  >
                    Next
                  </Button>
                </div>
              </div>
            </div>
          )}
        </aside>
      </section>

      {settingsOpen && (
        <div className="modal-backdrop" role="presentation" onMouseDown={(event) => {
          if (event.target === event.currentTarget) setSettingsOpen(false);
        }}>
          <section className="settings-card" role="dialog" aria-modal="true" aria-labelledby="settings-title">
            <button type="button" className="modal-close" onClick={() => setSettingsOpen(false)} aria-label="Close settings">×</button>
            <span className="eyebrow">BROWSER-ONLY AUTHENTICATION</span>
            <h2 id="settings-title">Connect to Microsoft Fabric</h2>
            <p>Connect once, choose one starting item, and load only the items related to it.</p>
            {error && <p className="settings-error" role="alert">{error}</p>}
            <label>
              Entra application (client) ID
              <Input value={clientId} onChange={(_, data) => setClientId(data.value)} placeholder="00000000-0000-0000-0000-000000000000" />
            </label>
            <label>
              Tenant ID
              <Input value={tenantId} onChange={(_, data) => setTenantId(data.value)} placeholder="00000000-0000-0000-0000-000000000000" />
            </label>
            <div className="settings-actions">
              <Button appearance="secondary" onClick={() => setSettingsOpen(false)}>Cancel</Button>
              <Button
                appearance="primary"
                disabled={busy || (!!clientId.trim() && !!tenantId.trim() && !authReady)}
                onClick={() => void handleLiveConnect()}
              >
                {busy
                  ? "Signing in…"
                  : clientId.trim() && tenantId.trim() && !authReady
                    ? "Preparing secure sign-in…"
                    : catalogEntries.length ? "Refresh catalog" : "Sign in and browse catalog"}
              </Button>
            </div>
            <small>Signs in as your work or school account using OAuth 2.0 authorization code flow with PKCE. Tokens stay in MSAL's browser session. Fabric access requires Workspace.Read.All and Item.ReadWrite.All. No client secret is used.</small>
            {catalogEntries.length > 0 && (
              <div className="catalog-picker">
                <div className="impact-list-heading">
                  <h3>OneLake Data Catalog</h3>
                  <span>{catalogEntries.length} items</span>
                </div>
                <Input
                  aria-label="Search Fabric catalog"
                  value={catalogQuery}
                  onChange={(_, data) => setCatalogQuery(data.value)}
                  placeholder="Search reports, models, lakehouses…"
                  size="small"
                />
                <div className="catalog-results">
                  {filteredCatalogEntries.map((entry) => (
                    <button
                      type="button"
                      key={entry.id}
                      className={`catalog-result ${selectedCatalogId === entry.id ? "catalog-result-selected" : ""}`}
                      onClick={() => void handleCatalogSelection(entry)}
                      disabled={busy}
                    >
                      <span className="catalog-result-type">{entry.type}</span>
                      <span className="catalog-result-name">{entry.name}</span>
                      <small>{entry.workspaceName}</small>
                    </button>
                  ))}
                  {filteredCatalogEntries.length === 0 && (
                    <p className="empty-list">No catalog items match that search.</p>
                  )}
                  {catalogMatches.length > filteredCatalogEntries.length && (
                    <small className="catalog-limit">Showing the first 60 matches. Refine your search to see others.</small>
                  )}
                </div>
                {selectedCatalogEntry && (
                  <div className="catalog-selection">
                    <div>
                      <strong>{selectedCatalogEntry.name}</strong>
                      <small>{selectedCatalogEntry.type} · {selectedCatalogEntry.workspaceName}</small>
                    </div>
                    <span
                      className="related-count"
                      aria-label={`${relatedCount ?? (relatedPreviewUnavailable ? "unknown" : "loading")} related entities`}
                    >
                      {relatedCount === null
                        ? relatedPreviewUnavailable ? "?" : <Spinner size="tiny" />
                        : relatedCountPartial ? `${relatedCount}+` : relatedCount}
                    </span>
                  </div>
                )}
                <div className="settings-actions">
                  <Button
                    appearance="primary"
                    disabled={!selectedCatalogEntry || relatedCount === null || busy}
                    onClick={() => void handleLoadRelatedEntities()}
                  >
                    {relatedCount === null
                      ? relatedPreviewUnavailable ? "Related count unavailable" : "Checking related items"
                      : `Load ${relatedCountPartial ? "at least " : ""}${relatedCount} related ${relatedCount === 1 ? "item" : "items"}`}
                  </Button>
                </div>
              </div>
            )}
          </section>
        </div>
      )}
    </main>
  );
}

export { App };
