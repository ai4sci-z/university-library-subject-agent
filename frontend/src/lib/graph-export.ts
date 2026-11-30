type QueryState<T> = { data?: T; isPending: boolean; isFetching: boolean; isError: boolean };

export function graphExportReadiness(
  overview: QueryState<{ ready: boolean; version: number | null }>,
  graph: QueryState<{ version: number | null }>
): { ready: boolean; version: number | null; reason: "ready" | "loading" | "error" | "empty" | "version" } {
  if (overview.isError || graph.isError) return { ready: false, version: null, reason: "error" };
  if (overview.isPending || overview.isFetching || graph.isPending || graph.isFetching) return { ready: false, version: null, reason: "loading" };
  if (!overview.data?.ready || !graph.data?.version) return { ready: false, version: null, reason: "empty" };
  if (overview.data.version !== graph.data.version) return { ready: false, version: null, reason: "version" };
  return { ready: true, version: graph.data.version, reason: "ready" };
}

/** Generation tokens reject late responses even after A -> B -> A navigation. */
export function createGraphRequestGuard() {
  let dependencies: readonly unknown[] = [];
  let generation = 0;
  return {
    update(next: readonly unknown[]) {
      if (next.length !== dependencies.length || next.some((value, index) => !Object.is(value, dependencies[index]))) {
        dependencies = [...next]; generation++;
      }
    },
    invalidate() { generation++; },
    capture: () => generation,
    isCurrent: (token: number) => token === generation
  };
}

export type GraphExportFile = {
  text: string; kind: "visible-subgraph" | "visible-relations" | "search-evidence"; format: "json" | "csv";
  graphVersion: number; nodeCount: number; edgeCount: number; evidenceCount: number;
};
type Declaration = Omit<GraphExportFile, "text"> & { sha256: string | null; digestUnavailable: boolean };
type Receipt = { recorded: boolean; semantics: string; contentVerified: boolean; graphVersion: number };

export async function graphFileDigest(text: string, provider: Pick<Crypto, "subtle"> | undefined = globalThis.crypto): Promise<string | null> {
  if (!provider?.subtle) return null;
  try {
    const bytes = await provider.subtle.digest("SHA-256", new TextEncoder().encode(text));
    return [...new Uint8Array(bytes)].map((value) => value.toString(16).padStart(2, "0")).join("");
  } catch {
    // HTTP intranet pages and browsers with unavailable crypto still produce an audited declaration.
    return null;
  }
}

export async function performAuditedGraphDownload(file: GraphExportFile, dependencies: {
  isCurrent: () => boolean; digest?: (text: string) => Promise<string | null>;
  audit: (input: Declaration) => Promise<Receipt>; download: () => void;
}): Promise<boolean> {
  if (!dependencies.isCurrent()) return false;
  const sha256 = await (dependencies.digest ?? graphFileDigest)(file.text);
  if (!dependencies.isCurrent()) return false;
  const receipt = await dependencies.audit({ kind: file.kind, format: file.format, graphVersion: file.graphVersion,
    nodeCount: file.nodeCount, edgeCount: file.edgeCount, evidenceCount: file.evidenceCount, sha256, digestUnavailable: sha256 === null });
  if (!dependencies.isCurrent()) return false;
  if (!receipt?.recorded || receipt.semantics !== "client_export_intent" || receipt.contentVerified !== false || receipt.graphVersion !== file.graphVersion) {
    throw new Error("导出确认失败，请重新加载后重试。");
  }
  dependencies.download();
  return true;
}
