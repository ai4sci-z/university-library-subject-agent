import { and, eq, inArray, sql, type SQLWrapper } from "drizzle-orm";
import { db } from "../db/client.js";
import { events, experts, frontierNews, graphEdges, graphNodes, resources, subjectDatabases } from "../db/schema.js";
import { sourceDetailPath, type CitationSource } from "./source-contract.js";

export interface PlatformSource {
  key: string; title: string; subject: string | null; summary: string | null;
  source: Extract<CitationSource, { kind: "platform" }>; detailUrl: string;
  fields: Record<string, unknown>;
}

type PlatformGraphNodeColumns = { nodeType: SQLWrapper; entityId: SQLWrapper };
type GraphNodeColumns = PlatformGraphNodeColumns & { id: SQLWrapper; graphVersion: SQLWrapper };
type GraphEdgeColumns = {
  srcId: SQLWrapper; dstId: SQLWrapper; edgeType: SQLWrapper;
  evidenceType: SQLWrapper; evidenceId: SQLWrapper; graphVersion: SQLWrapper;
};

// Drizzle table aliases embedded in raw correlated subqueries are rendered as
// physical table names. These fixed references pair with explicit SQL aliases.
const relationOwner: GraphNodeColumns = {
  id: sql.raw("current_relation_owner.id"),
  nodeType: sql.raw("current_relation_owner.node_type"),
  entityId: sql.raw("current_relation_owner.entity_id"),
  graphVersion: sql.raw("current_relation_owner.graph_version")
};
const relationOther: GraphNodeColumns = {
  id: sql.raw("current_relation_other.id"),
  nodeType: sql.raw("current_relation_other.node_type"),
  entityId: sql.raw("current_relation_other.entity_id"),
  graphVersion: sql.raw("current_relation_other.graph_version")
};
const supportingEdge: GraphEdgeColumns = {
  srcId: sql.raw("current_supporting_edge.src_id"),
  dstId: sql.raw("current_supporting_edge.dst_id"),
  edgeType: sql.raw("current_supporting_edge.edge_type"),
  evidenceType: sql.raw("current_supporting_edge.evidence_type"),
  evidenceId: sql.raw("current_supporting_edge.evidence_id"),
  graphVersion: sql.raw("current_supporting_edge.graph_version")
};
const communityEdge: GraphEdgeColumns = {
  srcId: sql.raw("current_community_edge.src_id"),
  dstId: sql.raw("current_community_edge.dst_id"),
  edgeType: sql.raw("current_community_edge.edge_type"),
  evidenceType: sql.raw("current_community_edge.evidence_type"),
  evidenceId: sql.raw("current_community_edge.evidence_id"),
  graphVersion: sql.raw("current_community_edge.graph_version")
};
const authorCandidate = {
  isActive: sql.raw("current_author_candidate.is_active"),
  name: sql.raw("current_author_candidate.name")
};
const subjectAuthorCandidate = {
  isActive: sql.raw("current_subject_author_candidate.is_active"),
  name: sql.raw("current_subject_author_candidate.name"),
  subject: sql.raw("current_subject_author_candidate.subject")
};
const exactText = (left: SQLWrapper, right: SQLWrapper) =>
  sql`BINARY ${left} = BINARY ${right}`;

/** Direct business nodes must still be public now; materialized rows are never an authorization decision. */
export function publicPlatformGraphNode(node: PlatformGraphNodeColumns = graphNodes, options: { newsMustBeHot?: boolean } = {}) {
  const newsHot = options.newsMustBeHot ? sql`AND ${frontierNews.hot} = true` : sql``;
  return sql`(
    (${node.nodeType} = 'resource' AND EXISTS (SELECT 1 FROM ${resources} WHERE ${resources.id} = ${node.entityId} AND ${resources.status} = 'published')) OR
    (${node.nodeType} = 'expert' AND EXISTS (SELECT 1 FROM ${experts} WHERE ${experts.id} = ${node.entityId} AND ${experts.isActive} = true)) OR
    (${node.nodeType} = 'journal' AND EXISTS (SELECT 1 FROM ${subjectDatabases} WHERE ${subjectDatabases.id} = ${node.entityId} AND ${subjectDatabases.status} = 'published')) OR
    (${node.nodeType} = 'event' AND EXISTS (SELECT 1 FROM ${events} WHERE ${events.id} = ${node.entityId} AND ${events.status} = 'published')) OR
    (${node.nodeType} = 'news' AND EXISTS (SELECT 1 FROM ${frontierNews} WHERE ${frontierNews.id} = ${node.entityId} AND ${frontierNews.status} = 'published' ${newsHot}))
  )`;
}

/**
 * A materialized relation is public only while its current business field still
 * supports the same endpoints. Status checks alone are insufficient: a live
 * resource can change subject, author or tags without rebuilding the graph.
 */
export function currentGraphRelation(edge: GraphEdgeColumns = graphEdges) {
  const normalizedAuthorList = sql`REGEXP_REPLACE(
    REGEXP_REPLACE(
      REGEXP_REPLACE(TRIM(${resources.author}), '[[:space:]等]+$', ''),
      '[[:space:]]+', ' '
    ),
    '[[:space:]]*[,，、;；][[:space:]]*', ','
  )`;
  const normalizedOtherExpertName = sql`TRIM(REGEXP_REPLACE(${experts.name}, '[[:space:]]+', ' '))`;
  const normalizedOtherExpertSubject = sql`TRIM(REGEXP_REPLACE(${experts.subject}, '[[:space:]]+', ' '))`;
  const normalizedResourceSubject = sql`TRIM(REGEXP_REPLACE(${resources.subject}, '[[:space:]]+', ' '))`;

  return sql`EXISTS (
    SELECT 1
    FROM ${graphNodes} AS current_relation_owner, ${graphNodes} AS current_relation_other
    WHERE ${relationOwner.graphVersion} = ${edge.graphVersion}
      AND ${relationOther.graphVersion} = ${edge.graphVersion}
      AND (
        (${relationOwner.id} = ${edge.srcId} AND ${relationOther.id} = ${edge.dstId}) OR
        (${relationOwner.id} = ${edge.dstId} AND ${relationOther.id} = ${edge.srcId})
      )
      AND (
        EXISTS (
          SELECT 1 FROM ${resources}
          WHERE ${resources.status} = 'published'
            AND ${relationOwner.nodeType} = 'resource'
            AND ${exactText(relationOwner.entityId, sql`CAST(${resources.id} AS CHAR)`)}
            AND ${edge.evidenceType} = 'db_field'
            AND ${edge.edgeType} = 'belongs_to'
            AND ${exactText(edge.evidenceId, sql`CONCAT('resources.', ${resources.id}, '.subject')`)}
            AND ${relationOther.nodeType} = 'subject'
            AND ${exactText(relationOther.entityId, normalizedResourceSubject)}
        ) OR
        EXISTS (
          SELECT 1 FROM ${resources}, JSON_TABLE(
            COALESCE(${resources.tags}, JSON_ARRAY()),
            '$[*]' COLUMNS (item VARCHAR(255) PATH '$')
          ) AS current_resource_tag
          WHERE ${resources.status} = 'published'
            AND ${relationOwner.nodeType} = 'resource'
            AND ${exactText(relationOwner.entityId, sql`CAST(${resources.id} AS CHAR)`)}
            AND ${edge.evidenceType} = 'db_field'
            AND ${edge.edgeType} = 'tagged'
            AND ${exactText(edge.evidenceId, sql`CONCAT('resources.', ${resources.id}, '.tags')`)}
            AND ${relationOther.nodeType} = 'area'
            AND ${exactText(sql`TRIM(REGEXP_REPLACE(current_resource_tag.item, '[[:space:]]+', ' '))`, relationOther.entityId)}
        ) OR
        EXISTS (
          SELECT 1 FROM ${resources}, ${experts}
          WHERE ${resources.status} = 'published'
            AND ${experts.isActive} = true
            AND ${relationOwner.nodeType} = 'resource'
            AND ${exactText(relationOwner.entityId, sql`CAST(${resources.id} AS CHAR)`)}
            AND ${relationOther.nodeType} = 'expert'
            AND ${exactText(relationOther.entityId, sql`CAST(${experts.id} AS CHAR)`)}
            AND ${edge.evidenceType} = 'field_match'
            AND ${edge.edgeType} = 'authored_by'
            AND ${exactText(edge.evidenceId, sql`CONCAT('resources.', ${resources.id}, '.author')`)}
            AND FIND_IN_SET(${normalizedOtherExpertName}, ${normalizedAuthorList}) > 0
            AND (
              (SELECT COUNT(*) FROM ${experts} AS current_author_candidate
                WHERE ${authorCandidate.isActive} = true
                  AND TRIM(REGEXP_REPLACE(${authorCandidate.name}, '[[:space:]]+', ' ')) = ${normalizedOtherExpertName}) = 1
              OR (
                ${normalizedOtherExpertSubject} = ${normalizedResourceSubject}
                AND (SELECT COUNT(*) FROM ${experts} AS current_subject_author_candidate
                  WHERE ${subjectAuthorCandidate.isActive} = true
                    AND TRIM(REGEXP_REPLACE(${subjectAuthorCandidate.name}, '[[:space:]]+', ' ')) = ${normalizedOtherExpertName}
                    AND TRIM(REGEXP_REPLACE(${subjectAuthorCandidate.subject}, '[[:space:]]+', ' ')) = ${normalizedResourceSubject}) = 1
              )
            )
        ) OR
        EXISTS (
          SELECT 1 FROM ${experts}
          WHERE ${experts.isActive} = true
            AND ${relationOwner.nodeType} = 'expert'
            AND ${exactText(relationOwner.entityId, sql`CAST(${experts.id} AS CHAR)`)}
            AND ${edge.evidenceType} = 'db_field'
            AND ${edge.edgeType} = 'belongs_to'
            AND ${exactText(edge.evidenceId, sql`CONCAT('experts.', ${experts.id}, '.subject')`)}
            AND ${relationOther.nodeType} = 'subject'
            AND ${exactText(relationOther.entityId, sql`TRIM(REGEXP_REPLACE(${experts.subject}, '[[:space:]]+', ' '))`)}
        ) OR
        EXISTS (
          SELECT 1 FROM ${experts}
          WHERE ${experts.isActive} = true
            AND ${relationOwner.nodeType} = 'expert'
            AND ${exactText(relationOwner.entityId, sql`CAST(${experts.id} AS CHAR)`)}
            AND ${edge.evidenceType} = 'db_field'
            AND ${edge.edgeType} = 'affiliated_with'
            AND ${exactText(edge.evidenceId, sql`CONCAT('experts.', ${experts.id}, '.institution')`)}
            AND ${relationOther.nodeType} = 'institution'
            AND ${exactText(relationOther.entityId, sql`TRIM(REGEXP_REPLACE(${experts.institution}, '[[:space:]]+', ' '))`)}
        ) OR
        EXISTS (
          SELECT 1 FROM ${experts}, JSON_TABLE(
            COALESCE(${experts.researchAreas}, JSON_ARRAY()),
            '$[*]' COLUMNS (item VARCHAR(255) PATH '$')
          ) AS current_research_area
          WHERE ${experts.isActive} = true
            AND ${relationOwner.nodeType} = 'expert'
            AND ${exactText(relationOwner.entityId, sql`CAST(${experts.id} AS CHAR)`)}
            AND ${edge.evidenceType} = 'db_field'
            AND ${edge.edgeType} = 'researches'
            AND ${exactText(edge.evidenceId, sql`CONCAT('experts.', ${experts.id}, '.researchAreas')`)}
            AND ${relationOther.nodeType} = 'area'
            AND ${exactText(sql`TRIM(REGEXP_REPLACE(current_research_area.item, '[[:space:]]+', ' '))`, relationOther.entityId)}
        ) OR
        EXISTS (
          SELECT 1 FROM ${subjectDatabases}
          WHERE ${subjectDatabases.status} = 'published'
            AND ${relationOwner.nodeType} = 'journal'
            AND ${exactText(relationOwner.entityId, sql`CAST(${subjectDatabases.id} AS CHAR)`)}
            AND ${edge.evidenceType} = 'db_field'
            AND ${edge.edgeType} = 'belongs_to'
            AND ${exactText(edge.evidenceId, sql`CONCAT('subject_databases.', ${subjectDatabases.id}, '.subject')`)}
            AND ${relationOther.nodeType} = 'subject'
            AND ${exactText(relationOther.entityId, sql`TRIM(REGEXP_REPLACE(${subjectDatabases.subject}, '[[:space:]]+', ' '))`)}
        ) OR
        EXISTS (
          SELECT 1 FROM ${events}
          WHERE ${events.status} = 'published'
            AND ${relationOwner.nodeType} = 'event'
            AND ${exactText(relationOwner.entityId, sql`CAST(${events.id} AS CHAR)`)}
            AND ${edge.evidenceType} = 'db_field'
            AND ${edge.edgeType} = 'belongs_to'
            AND ${exactText(edge.evidenceId, sql`CONCAT('events.', ${events.id}, '.subject')`)}
            AND ${relationOther.nodeType} = 'subject'
            AND ${exactText(relationOther.entityId, sql`TRIM(REGEXP_REPLACE(${events.subject}, '[[:space:]]+', ' '))`)}
        ) OR
        EXISTS (
          SELECT 1 FROM ${events}
          WHERE ${events.status} = 'published'
            AND ${relationOwner.nodeType} = 'event'
            AND ${exactText(relationOwner.entityId, sql`CAST(${events.id} AS CHAR)`)}
            AND ${edge.evidenceType} = 'field_match'
            AND ${edge.edgeType} = 'hosted_by'
            AND ${exactText(edge.evidenceId, sql`CONCAT('events.', ${events.id}, '.organizer')`)}
            AND ${relationOther.nodeType} = 'institution'
            AND ${exactText(relationOther.entityId, sql`TRIM(REGEXP_REPLACE(
              SUBSTRING_INDEX(SUBSTRING_INDEX(${events.organizer}, '·', 1), '•', 1),
              '[[:space:]]+', ' '
            ))`)}
        ) OR
        EXISTS (
          SELECT 1 FROM ${frontierNews}
          WHERE ${frontierNews.status} = 'published'
            AND ${frontierNews.hot} = true
            AND ${relationOwner.nodeType} = 'news'
            AND ${exactText(relationOwner.entityId, sql`CAST(${frontierNews.id} AS CHAR)`)}
            AND ${edge.evidenceType} = 'db_field'
            AND ${edge.edgeType} = 'belongs_to'
            AND ${exactText(edge.evidenceId, sql`CONCAT('frontier_news.', ${frontierNews.id}, '.subject')`)}
            AND ${relationOther.nodeType} = 'subject'
            AND ${exactText(relationOther.entityId, sql`TRIM(REGEXP_REPLACE(${frontierNews.subject}, '[[:space:]]+', ' '))`)}
        )
      )
  )`;
}

/** Derived concepts stay public only while at least one current source still supports them. */
export function publicGraphNode(node: GraphNodeColumns = graphNodes) {
  return sql`(
    ${publicPlatformGraphNode(node, { newsMustBeHot: true })} OR
    (${node.nodeType} IN ('subject', 'area', 'institution') AND EXISTS (
      SELECT 1 FROM ${graphEdges} AS current_supporting_edge
      WHERE ${supportingEdge.graphVersion} = ${node.graphVersion}
        AND (${supportingEdge.srcId} = ${node.id} OR ${supportingEdge.dstId} = ${node.id})
        AND ${currentGraphRelation(supportingEdge)}
    ))
  )`;
}

/** A public relation must retain both structural endpoints and current field evidence. */
export function publicGraphEdge() {
  return sql`(${graphEdgeEndpointsExist()} AND ${currentGraphRelation()})`;
}

/**
 * Community membership and importance are build-time projections. If any
 * original relation touching a community is no longer current, hide the
 * projection until the next graph build instead of ranking with stale data.
 */
export function publicGraphCommunity(graphVersion: SQLWrapper, communityId: SQLWrapper) {
  return sql`NOT EXISTS (
    SELECT 1
    FROM ${graphEdges} AS current_community_edge
    INNER JOIN ${graphNodes} AS current_community_src
      ON current_community_src.id = current_community_edge.src_id
      AND current_community_src.graph_version = current_community_edge.graph_version
    INNER JOIN ${graphNodes} AS current_community_dst
      ON current_community_dst.id = current_community_edge.dst_id
      AND current_community_dst.graph_version = current_community_edge.graph_version
    WHERE ${communityEdge.graphVersion} = ${graphVersion}
      AND current_community_edge.directed = 1
      AND (
        current_community_src.community_id = ${communityId}
        OR current_community_dst.community_id = ${communityId}
      )
      AND NOT (${currentGraphRelation(communityEdge)})
  )`;
}

/** Structural corruption is distinct from a valid endpoint that was later withdrawn. */
export function graphEdgeEndpointsExist() {
  return sql`(
    EXISTS (SELECT 1 FROM graph_nodes AS structural_src WHERE structural_src.id = ${graphEdges.srcId} AND structural_src.graph_version = ${graphEdges.graphVersion})
    AND EXISTS (SELECT 1 FROM graph_nodes AS structural_dst WHERE structural_dst.id = ${graphEdges.dstId} AND structural_dst.graph_version = ${graphEdges.graphVersion})
  )`;
}

/** Read only public columns and current visibility; materialized graph rows are not an authorization decision. */
export async function loadPlatformSources(keys: string[], options: { newsMustBeHot?: boolean } = {}): Promise<Map<string, PlatformSource>> {
  const ids = (type: string) => [...new Set(keys.flatMap((key) => {
    const match = key.match(new RegExp(`^${type}:([1-9]\\d{0,14})$`));
    return match ? [Number(match[1])] : [];
  }))];
  const result = new Map<string, PlatformSource>();
  const put = (nodeType: PlatformSource["source"]["nodeType"], row: { id: number; title: string; subject: string | null; summary: string | null }, fields: Record<string, unknown>) => {
    const entityId = String(row.id), key = `${nodeType}:${entityId}`;
    result.set(key, { key, title: row.title, subject: row.subject, summary: row.summary, fields,
      source: { kind: "platform", nodeType, entityId }, detailUrl: sourceDetailPath(nodeType, entityId)! });
  };
  if (ids("resource").length) {
    const rows = await db.select({ id: resources.id, title: resources.title, subject: resources.subject, summary: resources.author, author: resources.author, tags: resources.tags })
      .from(resources).where(and(inArray(resources.id, ids("resource")), eq(resources.status, "published")));
    for (const row of rows) put("resource", row, { subject: row.subject, author: row.author, tags: row.tags });
  }
  if (ids("expert").length) {
    const rows = await db.select({ id: experts.id, title: experts.name, subject: experts.subject, summary: experts.title, institution: experts.institution, researchAreas: experts.researchAreas })
      .from(experts).where(and(inArray(experts.id, ids("expert")), eq(experts.isActive, true)));
    for (const row of rows) put("expert", row, { subject: row.subject, institution: row.institution, researchAreas: row.researchAreas });
  }
  if (ids("journal").length) {
    const rows = await db.select({ id: subjectDatabases.id, title: subjectDatabases.name, subject: subjectDatabases.subject, summary: subjectDatabases.publisher, databaseType: subjectDatabases.databaseType })
      .from(subjectDatabases).where(and(inArray(subjectDatabases.id, ids("journal")), eq(subjectDatabases.status, "published")));
    for (const row of rows) put("journal", row, { subject: row.subject, databaseType: row.databaseType });
  }
  if (ids("event").length) {
    const rows = await db.select({ id: events.id, title: events.title, subject: events.subject, summary: events.organizer })
      .from(events).where(and(inArray(events.id, ids("event")), eq(events.status, "published")));
    for (const row of rows) put("event", row, { subject: row.subject, organizer: row.summary });
  }
  if (ids("news").length) {
    const rows = await db.select({ id: frontierNews.id, title: frontierNews.title, subject: frontierNews.subject })
      .from(frontierNews).where(and(inArray(frontierNews.id, ids("news")), eq(frontierNews.status, "published"), options.newsMustBeHot ? eq(frontierNews.hot, true) : undefined));
    for (const row of rows) put("news", { ...row, summary: null }, { subject: row.subject });
  }
  return result;
}

export function loadGraphPlatformSources(keys: string[]) {
  return loadPlatformSources(keys, { newsMustBeHot: true });
}

const evidenceTables: Record<string, string> = { resources: "resource", experts: "expert", subject_databases: "journal", events: "event", frontier_news: "news" };
export function evidenceSourceKey(evidenceId: string | null): string | null {
  const match = evidenceId?.match(/^(resources|experts|subject_databases|events|frontier_news)\.([1-9]\d{0,14})\.(subject|institution|researchAreas|author|tags|organizer)$/);
  return match ? `${evidenceTables[match[1]!]}:${match[2]}` : null;
}

type EvidenceRow = { evidenceType: string; evidenceId: string | null; evidenceText: string | null; edgeType: string };
const normalize = (value: string) => value.normalize("NFC").replace(/\s+/g, " ").trim();

/** Resolve the field against today's source; stale, unknown and fabricated assertions fail closed. */
export function authorizeRelationEvidence(row: EvidenceRow, endpointKeys: string[], sources: Map<string, PlatformSource>) {
  const ownerKey = evidenceSourceKey(row.evidenceId);
  const owner = ownerKey ? sources.get(ownerKey) : undefined;
  if (!owner || !endpointKeys.includes(owner.key)) return null;
  const otherKey = endpointKeys.find((key) => key !== owner.key);
  if (!otherKey) return null;
  const field = row.evidenceId!.split(".")[2]!;
  const value = owner.fields[field];
  const values = (Array.isArray(value) ? value : [value]).filter((item): item is string => typeof item === "string").map(normalize);
  const other = sources.get(otherKey);
  let matches = false;
  if (row.evidenceType === "db_field") {
    const expected: Record<string, [string, string]> = { subject: ["belongs_to", "subject"], institution: ["affiliated_with", "institution"], researchAreas: ["researches", "area"], tags: ["tagged", "area"] };
    const rule = expected[field];
    matches = Boolean(rule && row.edgeType === rule[0] && values.some((item) => otherKey === `${rule[1]}:${item}`));
  } else if (row.evidenceType === "field_match" && typeof value === "string") {
    if (field === "author" && row.edgeType === "authored_by" && other?.source.nodeType === "expert") {
      matches = value.replace(/[等\s]+$/g, "").split(/[,，、;；]/).map(normalize).includes(normalize(other.title));
    } else if (field === "organizer" && row.edgeType === "hosted_by") {
      matches = otherKey === `institution:${normalize(value.split(/[·•]/)[0] ?? "")}`;
    }
  }
  if (!matches) return null;
  // Do not replay old evidenceText: it may contain metadata withdrawn since the graph build.
  return { evidenceId: row.evidenceId!, evidenceType: row.evidenceType,
    evidenceText: `${field}：${values.join("、")}${row.evidenceType === "field_match" ? `；与「${other?.title ?? otherKey.slice(otherKey.indexOf(":") + 1)}」字段匹配（推断）` : ""}`,
    source: owner.source, sourceTitle: owner.title, detailUrl: owner.detailUrl };
}
