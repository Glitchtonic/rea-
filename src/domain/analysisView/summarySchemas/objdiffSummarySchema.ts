import { z } from "zod";
import { artifactSchema, summaryViewResultBase } from "../analysisViewBase.js";
import { commandSummaryContext } from "../commandObservationView.js";
import { objdiffCommandSummarySchema } from "../objdiffView.js";

export const objdiffSummaryViewResultSchema = z.strictObject({
  ...summaryViewResultBase,
  ...commandSummaryContext,
  parent_operation: z.literal("diff_objects_with_objdiff"),
  artifact: artifactSchema.nullable(),
  summary: objdiffCommandSummarySchema,
});
