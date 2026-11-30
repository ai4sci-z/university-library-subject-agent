import { z } from "zod";

export const idInput = z.object({
  id: z.number().int().positive()
});

export const listInput = z.object({
  keyword: z.string().trim().optional(),
  subject: z.string().trim().optional(),
  type: z.string().trim().optional(),
  page: z.number().int().positive().default(1),
  pageSize: z.number().int().min(1).max(100).default(20)
});
