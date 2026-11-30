import { z } from "zod";
import { adminProcedure, router } from "../trpc.js";
import { GRAPH_UPDATE_LIMITS, graphUpdateCreateInput } from "../lib/graph-update-contract.js";
import { cancelGraphUpdateRun, createGraphUpdateTask, exportGraphUpdateRun, getGraphUpdateTask,
  listGraphUpdateTasks, retryGraphUpdateRun, setGraphUpdateTaskEnabled } from "../lib/graph-update-store.js";

const id = z.number().int().positive().max(2_147_483_647);
const pagination = z.object({ page: z.number().int().min(1).max(1_000_000).default(1), pageSize: z.number().int().min(1).max(20).default(10) }).strict();

export const graphUpdatesRouter = router({
  contract: adminProcedure.query(() => GRAPH_UPDATE_LIMITS),
  create: adminProcedure.input(graphUpdateCreateInput).mutation(({ input, ctx }) => createGraphUpdateTask(input, ctx)),
  list: adminProcedure.input(pagination).query(({ input }) => listGraphUpdateTasks(input)),
  get: adminProcedure.input(pagination.extend({ id }).strict()).query(({ input }) => getGraphUpdateTask(input)),
  setEnabled: adminProcedure.input(z.object({ id, enabled: z.boolean() }).strict()).mutation(({ input, ctx }) => setGraphUpdateTaskEnabled(input.id, input.enabled, ctx)),
  cancel: adminProcedure.input(z.object({ runId: id }).strict()).mutation(({ input, ctx }) => cancelGraphUpdateRun(input.runId, ctx)),
  retry: adminProcedure.input(z.object({ runId: id, requestKey: z.string().uuid() }).strict()).mutation(({ input, ctx }) => retryGraphUpdateRun(input.runId, input.requestKey, ctx)),
  exportRun: adminProcedure.input(z.object({ runId: id, format: z.enum(["csv", "json"]) }).strict()).query(({ input, ctx }) => exportGraphUpdateRun(input.runId, input.format, ctx))
});
