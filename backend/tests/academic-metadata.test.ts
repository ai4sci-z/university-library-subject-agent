import assert from "node:assert/strict";
import { test } from "node:test";
import {
  JOURNAL_SOURCE_FIELD_MAPPING,
  RESOURCE_METADATA_FIELDS,
  buildResourceMetadata,
  mapSourceFields,
  validateMetadataRecord
} from "../src/lib/academic-metadata.ts";
import { resourcesRouter } from "../src/api/resources.ts";

test("metadata contract maps journal source columns to stable application fields", () => {
  const mapped = mapSourceFields({ name: "  学术期刊  ", english_name: "Journal", is_core: "true", ignored: "x" }, JOURNAL_SOURCE_FIELD_MAPPING);
  assert.deepEqual(mapped, { name: "  学术期刊  ", englishName: "Journal", isCore: "true" });
});

test("metadata validation normalizes values and reports required fields", () => {
  const result = validateMetadataRecord({ title: "  研究资源 ", subject: "计算机科学", resourceType: "paper", rightsStatus: "open_access", publicationYear: "2026" }, RESOURCE_METADATA_FIELDS);
  assert.equal(result.valid, true);
  assert.deepEqual(result.fields, { title: "研究资源", subject: "计算机科学", resourceType: "paper", publicationYear: 2026, rightsStatus: "open_access" });
  assert.deepEqual(validateMetadataRecord({ title: "资源" }, RESOURCE_METADATA_FIELDS).missing, ["subject", "resourceType", "rightsStatus"]);
});

test("resource persistence snapshot records contract version and adapter", () => {
  const snapshot = buildResourceMetadata({ title: "资源", subject: "历史学", resourceType: "paper", rightsStatus: "official_link_only" });
  assert.equal(snapshot.schemaVersion, "academic-metadata-v1");
  assert.equal(snapshot.adapter, "resource-admin-v1");
  assert.equal(snapshot.valid, true);
  assert.deepEqual(snapshot.missingFields, []);
});

test("resource metadata contract is readable without exposing data rows", async () => {
  const contract = await resourcesRouter.createCaller({ user: null, authMethod: null }).metadataContract();
  assert.equal(contract.schemaVersion, "academic-metadata-v1");
  assert.deepEqual(contract.models.map((model) => model.name), ["resource", "journal"]);
  assert.equal(contract.models[1]?.sourceMapping.english_name, "englishName");
});
