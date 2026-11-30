import { researchEvalSha256 } from "./research-eval-canary.js";

export const RESEARCH_EVAL_PRODUCT_LINEAGE_CONTRACT_VERSION = "research-eval-product-lineage.v1";

const SHA256_PATTERN = /^[0-9a-f]{64}$/;

export type ResearchEvalTraceScope = "infrastructure" | "ledger" | "agent_binding" | "product_lineage";

export interface ResearchEvalBindingIdentity {
  runId: number;
  projectId: number;
  manuscriptId: number;
  inputRevisionId: number;
  outputProposalId: number | null;
  planId: number | null;
  planVersionId: number | null;
  planContentHash: string | null;
  contextPacketId: number | null;
  contextPacketHash: string | null;
  version: number;
}

export function researchEvalResearchBindingHash(binding: ResearchEvalBindingIdentity): string {
  return researchEvalSha256({
    runId: binding.runId,
    projectId: binding.projectId,
    manuscriptId: binding.manuscriptId,
    inputRevisionId: binding.inputRevisionId,
    outputProposalId: binding.outputProposalId,
    planId: binding.planId,
    planVersionId: binding.planVersionId,
    planContentHash: binding.planContentHash,
    contextPacketId: binding.contextPacketId,
    contextPacketHash: binding.contextPacketHash,
    version: binding.version
  });
}

export interface ResearchEvalProductLineageEvidence {
  evidenceHash: string;
  claimHash: string;
  sourceSnapshotHash: string;
  regionContentHash: string | null;
  regionLocatorHash: string | null;
}

export interface ResearchEvalProductLineageMaterial {
  bindingVersion: number;
  bindingHash: string;
  inputRevisionHash: string;
  outputProposalHash: string;
  sourceSnapshotHashes: readonly string[];
  claimHashes: readonly string[];
  evidence: readonly ResearchEvalProductLineageEvidence[];
  artifactHashes: readonly string[];
}

export interface ResearchEvalProductLineageManifest {
  contractVersion: typeof RESEARCH_EVAL_PRODUCT_LINEAGE_CONTRACT_VERSION;
  scope: "product_lineage";
  binding: {
    version: number;
    hash: string;
    inputRevisionHash: string;
    outputProposalHash: string;
  };
  sourceSnapshotHashes: string[];
  claimHashes: string[];
  evidence: ResearchEvalProductLineageEvidence[];
  artifactHashes: string[];
}

export interface ResearchEvalProductLineageSummary {
  scope: "product_lineage";
  contractVersion: typeof RESEARCH_EVAL_PRODUCT_LINEAGE_CONTRACT_VERSION;
  sourceCount: number;
  claimCount: number;
  evidenceCount: number;
  artifactCount: number;
}

export interface ResearchEvalProductLineageReceipt {
  manifest: ResearchEvalProductLineageManifest;
  manifestHash: string;
  summary: ResearchEvalProductLineageSummary;
}

export class ResearchEvalProductLineageError extends Error {
  constructor(
    public readonly category: "invalid_hash" | "missing_lineage" | "duplicate_lineage" | "orphan_evidence",
    message: string
  ) {
    super(message);
    this.name = "ResearchEvalProductLineageError";
  }
}

function assertHash(value: string, label: string): void {
  if (!SHA256_PATTERN.test(value)) {
    throw new ResearchEvalProductLineageError("invalid_hash", `${label} 必须是小写 SHA-256`);
  }
}

function sortedUniqueHashes(values: readonly string[], label: string): string[] {
  if (values.length === 0) {
    throw new ResearchEvalProductLineageError("missing_lineage", `${label} 不能为空`);
  }
  for (const value of values) assertHash(value, label);
  const result = [...new Set(values)].sort();
  if (result.length !== values.length) {
    throw new ResearchEvalProductLineageError("duplicate_lineage", `${label} 不能包含重复项`);
  }
  return result;
}

function compareEvidence(left: ResearchEvalProductLineageEvidence, right: ResearchEvalProductLineageEvidence): number {
  return left.evidenceHash.localeCompare(right.evidenceHash)
    || left.claimHash.localeCompare(right.claimHash)
    || left.sourceSnapshotHash.localeCompare(right.sourceSnapshotHash);
}

/**
 * Materializes the only full product-lineage contract used by research evals.
 * Callers must resolve mutable database rows to immutable hashes before entering
 * this boundary. Raw claims, excerpts, prompts, answers, URLs and internal IDs
 * are intentionally impossible to represent in the persisted manifest.
 */
export function buildResearchEvalProductLineage(
  material: ResearchEvalProductLineageMaterial
): ResearchEvalProductLineageReceipt {
  if (!Number.isSafeInteger(material.bindingVersion) || material.bindingVersion < 1) {
    throw new ResearchEvalProductLineageError("missing_lineage", "Agent binding version 不合法");
  }
  assertHash(material.bindingHash, "Agent binding hash");
  assertHash(material.inputRevisionHash, "输入修订 hash");
  assertHash(material.outputProposalHash, "输出 proposal hash");

  const sourceSnapshotHashes = sortedUniqueHashes(material.sourceSnapshotHashes, "来源快照血缘");
  const claimHashes = sortedUniqueHashes(material.claimHashes, "主张血缘");
  const artifactHashes = sortedUniqueHashes(material.artifactHashes, "产物血缘");
  if (material.evidence.length === 0) {
    throw new ResearchEvalProductLineageError("missing_lineage", "证据血缘不能为空");
  }
  const sourceSet = new Set(sourceSnapshotHashes);
  const claimSet = new Set(claimHashes);
  const evidenceKeys = new Set<string>();
  const evidence = material.evidence.map((item) => {
    assertHash(item.evidenceHash, "证据 hash");
    assertHash(item.claimHash, "证据主张 hash");
    assertHash(item.sourceSnapshotHash, "证据来源快照 hash");
    if (item.regionContentHash !== null) assertHash(item.regionContentHash, "证据区域内容 hash");
    if (item.regionLocatorHash !== null) assertHash(item.regionLocatorHash, "证据区域定位 hash");
    if ((item.regionContentHash === null) !== (item.regionLocatorHash === null)) {
      throw new ResearchEvalProductLineageError("missing_lineage", "证据区域内容与定位 hash 必须成对出现");
    }
    if (!claimSet.has(item.claimHash) || !sourceSet.has(item.sourceSnapshotHash)) {
      throw new ResearchEvalProductLineageError("orphan_evidence", "证据必须引用冻结主张与来源快照");
    }
    const identity = `${item.evidenceHash}:${item.claimHash}:${item.sourceSnapshotHash}`;
    if (evidenceKeys.has(identity)) {
      throw new ResearchEvalProductLineageError("duplicate_lineage", "证据血缘不能重复");
    }
    evidenceKeys.add(identity);
    return { ...item };
  }).sort(compareEvidence);

  const manifest: ResearchEvalProductLineageManifest = {
    contractVersion: RESEARCH_EVAL_PRODUCT_LINEAGE_CONTRACT_VERSION,
    scope: "product_lineage",
    binding: {
      version: material.bindingVersion,
      hash: material.bindingHash,
      inputRevisionHash: material.inputRevisionHash,
      outputProposalHash: material.outputProposalHash
    },
    sourceSnapshotHashes,
    claimHashes,
    evidence,
    artifactHashes
  };
  return {
    manifest,
    manifestHash: researchEvalSha256(manifest),
    summary: {
      scope: "product_lineage",
      contractVersion: RESEARCH_EVAL_PRODUCT_LINEAGE_CONTRACT_VERSION,
      sourceCount: sourceSnapshotHashes.length,
      claimCount: claimHashes.length,
      evidenceCount: evidence.length,
      artifactCount: artifactHashes.length
    }
  };
}

export function traceScopeLabel(scope: ResearchEvalTraceScope): string {
  if (scope === "product_lineage") return "完整产品血缘";
  if (scope === "agent_binding") return "Agent 绑定";
  if (scope === "ledger") return "执行账本";
  return "基础设施不变量";
}
