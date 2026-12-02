import { z } from "zod";
import { commandObservationSchema } from "../commandObservation.js";
import { OBJDIFF_OPERATIONS } from "../objdiff.js";
import {
  objdiffChangesSchema,
  objdiffDiffKind,
  objdiffDiffResultSchema,
  objdiffInstructionRowSchema,
  objdiffReportSchema,
  objdiffSymbolRows,
  type ObjdiffMeasures,
} from "../objdiffOutput.js";
import { isRecord } from "../../kernel/isRecord.js";
import { boundedList } from "../boundedList.js";
import { err, ok } from "../result.js";
import {
  boundedViewMessages,
  completeWithinViewCoverage,
  pageViewCoverage,
} from "./analysisViewCoverage.js";
import {
  analysisViewInputError,
  invalidAnalysisView,
} from "./analysisViewErrors.js";
import type { AnalysisViewParent } from "./analysisViewParent.js";
import {
  commandObservationContext,
  readRetainedCommandObservation,
} from "./commandObservationView.js";
import {
  ownedView,
  type AdmittedView,
  type SummaryAnalysisView,
} from "./analysisViewShape.js";

/** Rows a summary lists before the objdiff view pages the rest. */
export const OBJDIFF_SUMMARY_ROW_LIMIT = 32;

const COLLECTIONS = [
  "symbols",
  "instructions",
  "units",
  "changed_units",
] as const;

/** Caller-selected page of retained objdiff output. */
export const objdiffViewRequestSchema = z.strictObject({
  kind: z.literal("objdiff"),
  collection: z
    .enum(COLLECTIONS)
    .describe(
      "symbols: every compared symbol, worst match first (diff and project_diff). instructions: the aligned instruction rows of one symbol (diff and project_diff; needs symbol). units: the project's units, worst match first (report). changed_units: the units whose measures changed (report_changes).",
    ),
  symbol: z
    .string()
    .min(1)
    .exactOptional()
    .describe(
      "Exact symbol name from a symbols page; required for instructions and refused for other collections.",
    ),
  offset: z.int().nonnegative().default(0),
  limit: z.int().positive().max(256).default(32),
});
type ObjdiffViewRequest = z.output<typeof objdiffViewRequestSchema>;

const measuresSchema = z.strictObject({
  fuzzy_match_percent: z.number(),
  matched_code_percent: z.number(),
  matched_data_percent: z.number(),
  matched_functions_percent: z.number(),
  total_code: z.string(),
  matched_code: z.string(),
  total_data: z.string(),
  matched_data: z.string(),
  total_functions: z.int().nonnegative(),
  matched_functions: z.int().nonnegative(),
  total_units: z.int().nonnegative(),
});

const measuresOf = ({
  fuzzy_match_percent,
  matched_code_percent,
  matched_data_percent,
  matched_functions_percent,
  total_code,
  matched_code,
  total_data,
  matched_data,
  total_functions,
  matched_functions,
  total_units,
}: ObjdiffMeasures): z.output<typeof measuresSchema> => ({
  fuzzy_match_percent,
  matched_code_percent,
  matched_data_percent,
  matched_functions_percent,
  total_code,
  matched_code,
  total_data,
  matched_data,
  total_functions,
  matched_functions,
  total_units,
});

/** One compared symbol, as the symbols page and the summary list it. */
export const objdiffSymbolItemSchema = z.strictObject({
  name: z.string(),
  demangled_name: z.string().nullable(),
  kind: z.enum(["function", "object", "section", "unknown"]),
  in_target: z.boolean(),
  in_base: z.boolean(),
  target_size: z.string().nullable(),
  base_size: z.string().nullable(),
  match_percent: z
    .number()
    .nullable()
    .describe("objdiff's match percentage; null when no pairing was made."),
});

const unitItemSchema = z.strictObject({
  name: z.string(),
  measures: measuresSchema,
});

const changedUnitItemSchema = z.strictObject({
  name: z.string(),
  from: measuresSchema.nullable(),
  to: measuresSchema.nullable(),
});

/** One instruction row, aligned across the two objects. */
export const objdiffInstructionItemSchema = z.strictObject({
  row: z.int().nonnegative(),
  diff_kind: z
    .string()
    .describe(
      "none, replace, delete, insert, op_mismatch or arg_mismatch, from objdiff's DIFF_ kinds.",
    ),
  target: z
    .strictObject({ address: z.string().nullable(), text: z.string() })
    .nullable(),
  base: z
    .strictObject({ address: z.string().nullable(), text: z.string() })
    .nullable(),
});

/** What the objdiff summary reports about the retained output. */
const factsSchema = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("diff"),
    target_symbol_count: z
      .int()
      .nonnegative()
      .nullable()
      .describe("Symbols in the target object; null when objdiff listed none."),
    base_symbol_count: z
      .int()
      .nonnegative()
      .nullable()
      .describe("Symbols in the base object; null when objdiff listed none."),
    compared_symbol_count: z.int().nonnegative(),
    fully_matched_count: z.int().nonnegative(),
    partially_matched_count: z.int().nonnegative(),
    missing_from_base_count: z.int().nonnegative(),
    only_in_base_count: z.int().nonnegative(),
    symbols: z.array(objdiffSymbolItemSchema),
    omitted_symbol_count: z.int().nonnegative(),
  }),
  z.strictObject({
    kind: z.literal("report"),
    measures: measuresSchema,
    unit_count: z.int().nonnegative(),
    units: z.array(unitItemSchema),
    omitted_unit_count: z.int().nonnegative(),
  }),
  z.strictObject({
    kind: z.literal("report_changes"),
    from: measuresSchema,
    to: measuresSchema,
    changed_unit_count: z.int().nonnegative(),
    changed_units: z.array(changedUnitItemSchema),
    omitted_unit_count: z.int().nonnegative(),
  }),
  z.strictObject({
    kind: z.literal("unparsed"),
    reason: z.string(),
  }),
]);

/**
 * Every completion fact of the command, the parsed objdiff facts and the
 * output sizes. The text itself stays in the complete parent.
 */
export const objdiffCommandSummarySchema = commandObservationSchema
  .omit({ stdout: true, stderr: true })
  .extend({
    available_counts: z.strictObject({
      stdout_utf16_units: z.int().nonnegative(),
      stderr_utf16_units: z.int().nonnegative(),
    }),
    objdiff: factsSchema,
  });

/** Fixed-size context of one page. */
export const objdiffPageContextSchema = z.strictObject({
  collection: z.enum(COLLECTIONS),
  operation: z.enum(OBJDIFF_OPERATIONS),
  /** The symbol an instructions page selected. */
  symbol: objdiffSymbolItemSchema.nullable(),
});

export const objdiffViewItemsSchema = z.union([
  z.array(objdiffSymbolItemSchema),
  z.array(objdiffInstructionItemSchema),
  z.array(unitItemSchema),
  z.array(changedUnitItemSchema),
]);

type ParsedOutput =
  | { readonly status: "parsed"; readonly json: unknown }
  | { readonly status: "unparsed"; readonly reason: string };

/** objdiff's stdout as JSON, or why it is not usable. */
const parseStdout = (
  report: z.output<typeof commandObservationSchema>,
): ParsedOutput => {
  if (report.completion_status !== "complete")
    return {
      status: "unparsed",
      reason: `The command's completion status is ${report.completion_status}, so its output is not a result.`,
    };
  if (report.output_truncated)
    return {
      status: "unparsed",
      reason:
        "The captured output was truncated at max_output_bytes; a cut JSON document is not parsed.",
    };
  if (report.exit_code !== 0)
    return {
      status: "unparsed",
      reason: `objdiff exited with ${String(report.exit_code)}; stderr in the parent Evidence says why.`,
    };
  try {
    return { status: "parsed", json: JSON.parse(report.stdout) as unknown };
  } catch {
    return {
      status: "unparsed",
      reason: "stdout is not a JSON document.",
    };
  }
};

type Operation = (typeof OBJDIFF_OPERATIONS)[number];

const operationOf = (parameters: unknown): Operation | undefined => {
  const value = isRecord(parameters) ? parameters.operation : undefined;
  return OBJDIFF_OPERATIONS.find((operation) => operation === value);
};

/** A unit's worst-first rank: ascending fuzzy match, then name. */
const byWorstUnit = (
  a: { readonly name: string; readonly fuzzy: number },
  b: { readonly name: string; readonly fuzzy: number },
) => a.fuzzy - b.fuzzy || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0);

const symbolRowsOf = (json: unknown) => {
  const parsed = objdiffDiffResultSchema.safeParse(json);
  return parsed.success
    ? {
        ok: true as const,
        result: parsed.data,
        rows: objdiffSymbolRows(parsed.data),
      }
    : { ok: false as const };
};

/** Facts for the summary of one parsed objdiff result. */
const summaryFacts = (
  operation: Operation,
  output: ParsedOutput,
): z.output<typeof factsSchema> => {
  if (output.status === "unparsed")
    return { kind: "unparsed", reason: output.reason };
  const malformed = (what: string) => ({
    kind: "unparsed" as const,
    reason: `stdout is JSON but not objdiff's ${what}.`,
  });
  if (operation === "diff" || operation === "project_diff") {
    const parsed = symbolRowsOf(output.json);
    if (!parsed.ok) return malformed("diff result");
    const { rows, result } = parsed;
    const listed = boundedList(rows, OBJDIFF_SUMMARY_ROW_LIMIT);
    const paired = rows.filter((row) => row.in_target && row.in_base);
    return {
      kind: "diff",
      target_symbol_count:
        result.left === undefined ? null : result.left.symbols.length,
      base_symbol_count:
        result.right === undefined ? null : result.right.symbols.length,
      compared_symbol_count: rows.length,
      fully_matched_count: paired.filter((row) => row.match_percent === 100)
        .length,
      partially_matched_count: paired.filter((row) => row.match_percent !== 100)
        .length,
      missing_from_base_count: rows.filter((row) => !row.in_base).length,
      only_in_base_count: rows.filter((row) => !row.in_target).length,
      symbols: [...listed.items],
      omitted_symbol_count: listed.omitted,
    };
  }
  if (operation === "report") {
    const parsed = objdiffReportSchema.safeParse(output.json);
    if (!parsed.success) return malformed("report");
    const units = unitItems(parsed.data);
    const listed = boundedList(units, OBJDIFF_SUMMARY_ROW_LIMIT);
    return {
      kind: "report",
      measures: measuresOf(parsed.data.measures),
      unit_count: units.length,
      units: [...listed.items],
      omitted_unit_count: listed.omitted,
    };
  }
  if (operation === "report_changes") {
    const parsed = objdiffChangesSchema.safeParse(output.json);
    if (!parsed.success) return malformed("report changes");
    const changed = changedUnitItems(parsed.data);
    const listed = boundedList(changed, OBJDIFF_SUMMARY_ROW_LIMIT);
    return {
      kind: "report_changes",
      from: measuresOf(parsed.data.from),
      to: measuresOf(parsed.data.to),
      changed_unit_count: changed.length,
      changed_units: [...listed.items],
      omitted_unit_count: listed.omitted,
    };
  }
  return {
    kind: "unparsed",
    reason: "The version operation prints a banner, not a result.",
  };
};

const unitItems = (
  report: z.output<typeof objdiffReportSchema>,
): z.output<typeof unitItemSchema>[] =>
  report.units
    .map((unit) => ({
      fuzzy: unit.measures.fuzzy_match_percent,
      item: { name: unit.name, measures: measuresOf(unit.measures) },
    }))
    .sort((a, b) =>
      byWorstUnit(
        { name: a.item.name, fuzzy: a.fuzzy },
        { name: b.item.name, fuzzy: b.fuzzy },
      ),
    )
    .map(({ item }) => item);

const changedUnitItems = (
  changes: z.output<typeof objdiffChangesSchema>,
): z.output<typeof changedUnitItemSchema>[] =>
  changes.units.map((unit) => ({
    name: unit.name,
    from: unit.from === undefined ? null : measuresOf(unit.from),
    to: unit.to === undefined ? null : measuresOf(unit.to),
  }));

/** Rows of one symbol, aligned: objdiff lists the same row index on both sides. */
const instructionItems = (
  json: unknown,
  name: string,
): readonly z.output<typeof objdiffInstructionItemSchema>[] | undefined => {
  if (!isRecord(json)) return undefined;
  const rowsOf = (side: unknown) => {
    const symbols =
      isRecord(side) && Array.isArray(side.symbols) ? side.symbols : [];
    const symbol: unknown = symbols.find(
      (candidate) => isRecord(candidate) && candidate.name === name,
    );
    if (symbol === undefined) return undefined;
    const parsed = z
      .object({
        instructions: z.array(objdiffInstructionRowSchema).default([]),
      })
      .safeParse(symbol);
    return parsed.success ? parsed.data.instructions : undefined;
  };
  const left = rowsOf(json.left);
  const right = rowsOf(json.right);
  if (left === undefined && right === undefined) return undefined;
  const count = Math.max(
    left === undefined ? 0 : left.length,
    right === undefined ? 0 : right.length,
  );
  const side = (
    row: z.output<typeof objdiffInstructionRowSchema> | undefined,
  ) =>
    row?.instruction === undefined
      ? null
      : {
          address: row.instruction.address ?? null,
          text: row.instruction.formatted ?? "",
        };
  return Array.from({ length: count }, (_, index) => {
    const l = left?.[index];
    const r = right?.[index];
    return {
      row: index,
      diff_kind: objdiffDiffKind(l?.diff_kind ?? r?.diff_kind),
      target: side(l),
      base: side(r),
    };
  });
};

/** Project retained diff_objects_with_objdiff Evidence into a summary or a page. */
export const projectObjdiffView = (
  parent: AnalysisViewParent,
  admitted: AdmittedView,
) => {
  const context = commandObservationContext(parent);
  if (!context.ok) return context;
  const operation = operationOf(context.value.parameters);
  if (operation === undefined)
    return invalidAnalysisView(
      "The retained objdiff Evidence records no known operation.",
    );
  const report = readRetainedCommandObservation(parent, context.value.artifact);
  if (!report.ok) return report;
  const summaryView = ownedView<SummaryAnalysisView>(admitted, "summary");
  if (summaryView !== undefined)
    return summaryProjection(
      parent,
      context.value,
      summaryView,
      operation,
      report.value,
    );
  const pageView = ownedView<ObjdiffViewRequest>(admitted, "objdiff");
  if (pageView === undefined)
    return invalidAnalysisView(
      "objdiff Evidence supports summary and objdiff views.",
    );
  return pageProjection(
    parent,
    context.value,
    pageView,
    operation,
    report.value,
  );
};

type Context = Extract<
  ReturnType<typeof commandObservationContext>,
  { ok: true }
>["value"];
type Report = z.output<typeof commandObservationSchema>;

const summaryProjection = (
  _parent: AnalysisViewParent,
  context: Context,
  view: SummaryAnalysisView,
  operation: Operation,
  report: Report,
) => {
  const { stdout, stderr, ...facts } = report;
  return ok({
    kind: "summary" as const,
    view,
    ...context.shared,
    coverage: completeWithinViewCoverage(1),
    parent_operation: "diff_objects_with_objdiff" as const,
    summary: {
      ...facts,
      available_counts: {
        stdout_utf16_units: stdout.length,
        stderr_utf16_units: stderr.length,
      },
      objdiff: summaryFacts(operation, parseStdout(report)),
    },
  });
};

const pageProjection = (
  parent: AnalysisViewParent,
  context: Context,
  view: ObjdiffViewRequest,
  operation: Operation,
  report: Report,
) => {
  const refuse = (message: string) => invalidAnalysisView(message);
  const needsDiff =
    view.collection === "symbols" || view.collection === "instructions";
  if (needsDiff && operation !== "diff" && operation !== "project_diff")
    return refuse(
      `The ${view.collection} collection reads a diff or project_diff result, not ${operation}.`,
    );
  if (view.collection === "units" && operation !== "report")
    return refuse(
      `The units collection reads a report result, not ${operation}.`,
    );
  if (view.collection === "changed_units" && operation !== "report_changes")
    return refuse(
      `The changed_units collection reads a report_changes result, not ${operation}.`,
    );
  if (view.collection === "instructions" && view.symbol === undefined)
    return refuse("The instructions collection requires an exact symbol name.");
  if (view.collection !== "instructions" && view.symbol !== undefined)
    return refuse("symbol selects only the instructions collection.");
  const artifact = context.artifact;
  if (artifact === null)
    return refuse(
      "This Evidence binds no artifact and retains no result to page.",
    );
  const output = parseStdout(report);
  if (output.status === "unparsed") return refuse(output.reason);
  const base = {
    kind: "objdiff" as const,
    view,
    parent_operation: "diff_objects_with_objdiff" as const,
    ...context.shared,
    artifact,
  };
  const page = <T>(rows: readonly T[]) => ({
    items: rows.slice(view.offset, view.offset + view.limit),
    coverage: pageViewCoverage(
      view.offset,
      rows.slice(view.offset, view.offset + view.limit).length,
      rows.length,
    ),
  });
  if (view.collection === "units") {
    const parsed = objdiffReportSchema.safeParse(output.json);
    if (!parsed.success)
      return refuse("stdout is JSON but not objdiff's report.");
    const { items, coverage } = page(unitItems(parsed.data));
    return ok({
      ...base,
      objdiff: { collection: view.collection, operation, symbol: null },
      items,
      coverage,
    });
  }
  if (view.collection === "changed_units") {
    const parsed = objdiffChangesSchema.safeParse(output.json);
    if (!parsed.success)
      return refuse("stdout is JSON but not objdiff's report changes.");
    const { items, coverage } = page(changedUnitItems(parsed.data));
    return ok({
      ...base,
      objdiff: { collection: view.collection, operation, symbol: null },
      items,
      coverage,
    });
  }
  const parsed = symbolRowsOf(output.json);
  if (!parsed.ok)
    return refuse("stdout is JSON but not objdiff's diff result.");
  if (view.collection === "symbols") {
    const { items, coverage } = page(parsed.rows);
    return ok({
      ...base,
      objdiff: { collection: view.collection, operation, symbol: null },
      items,
      coverage,
    });
  }
  const symbol = parsed.rows.find((row) => row.name === view.symbol);
  const rows =
    symbol === undefined || view.symbol === undefined
      ? undefined
      : instructionItems(output.json, view.symbol);
  if (symbol === undefined || rows === undefined)
    return err(
      analysisViewInputError([
        {
          path: ["view", "symbol"],
          reason: "invalid_value",
          message: `No compared symbol is named ${JSON.stringify(view.symbol)}; list the names with the symbols collection.`,
        },
      ]),
    );
  const { items, coverage } = page(rows);
  return ok({
    ...base,
    objdiff: { collection: view.collection, operation, symbol },
    items,
    coverage,
    unknowns: boundedViewMessages(
      [
        ...context.shared.unknowns,
        "Instruction rows are objdiff's alignment of the two objects; a row with no target or base text is an instruction only the other side has.",
      ],
      parent.evidenceId,
      "unknowns",
    ),
  });
};
