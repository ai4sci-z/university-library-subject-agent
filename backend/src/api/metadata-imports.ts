import { z } from "zod";
import { adminProcedure, router } from "../trpc.js";
import { JOURNAL_METADATA_FIELDS, JOURNAL_SOURCE_FIELD_MAPPING } from "../lib/academic-metadata.js";
import { DEFAULT_QUALITY_RULES, QualityRulesSchema, MAX_METADATA_IMPORT_CSV_BYTES, MAX_METADATA_IMPORT_ROWS } from "../lib/metadata-import-quality.js";
import {
  applyMetadataImport, createMetadataImport, exportMetadataImport, getMetadataImport, listMetadataImports
} from "../lib/metadata-import-store.js";

const batchId = z.number().int().positive().max(2_147_483_647);
const idInput = z.object({ id: batchId }).strict();

export const metadataImportsRouter = router({
  contract: adminProcedure.query(() => ({
    defaultRules: DEFAULT_QUALITY_RULES, fieldMapping: JOURNAL_SOURCE_FIELD_MAPPING, fields: JOURNAL_METADATA_FIELDS,
    maxRows: MAX_METADATA_IMPORT_ROWS, maxCsvBytes: MAX_METADATA_IMPORT_CSV_BYTES
  })),
  create: adminProcedure.input(z.object({
    sourceName: z.string().trim().min(1).max(160).refine((value) => !/[\u0000-\u001f\u007f]/.test(value), "来源名称不能包含控制字符"),
    csv: z.string().min(1).max(MAX_METADATA_IMPORT_CSV_BYTES)
      .refine((value) => Buffer.byteLength(value, "utf8") <= MAX_METADATA_IMPORT_CSV_BYTES, "CSV 不能超过 512KB"),
    rules: QualityRulesSchema,
    parentBatchId: batchId.optional()
  }).strict()).mutation(({ input, ctx }) => createMetadataImport(input, ctx)),
  list: adminProcedure.input(z.object({
    page: z.number().int().min(1).max(1_000_000).default(1),
    pageSize: z.number().int().min(1).max(20).default(20)
  }).strict()).query(({ input }) => listMetadataImports(input)),
  get: adminProcedure.input(idInput).query(({ input }) => getMetadataImport(input.id)),
  commit: adminProcedure.input(idInput).mutation(({ input, ctx }) => applyMetadataImport(input.id, ctx)),
  export: adminProcedure.input(idInput.extend({ format: z.enum(["csv", "json"]) }).strict())
    .query(({ input, ctx }) => exportMetadataImport(input.id, input.format, ctx))
});
