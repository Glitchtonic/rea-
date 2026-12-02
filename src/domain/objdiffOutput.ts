import { z } from "zod";

/**
 * objdiff-cli's one-shot JSON, read for the facts REA reports. objdiff writes
 * protobuf JSON (objdiff-core protos/diff.proto and report.proto): 64-bit
 * integers are decimal strings, an unset or zero scalar is omitted, and an
 * `optional` float such as match_percent is present exactly when it was set.
 * Unknown members are dropped, so the instruction rows of every symbol never
 * enter a summary.
 */

/** A protobuf 64-bit integer as objdiff writes it: a decimal string. */
const uint64Schema = z.union([
  z.string().regex(/^\d+$/u),
  z.number().int().nonnegative().transform(String),
]);

const diffSymbolSchema = z.object({
  name: z.string(),
  demangled_name: z.string().optional(),
  address: uint64Schema.optional(),
  size: uint64Schema.optional(),
  kind: z.string().optional(),
  target_symbol: z.int().nonnegative().optional(),
  match_percent: z.number().optional(),
});

const diffSectionSchema = z.object({
  name: z.string(),
  kind: z.string().optional(),
  size: uint64Schema.optional(),
  match_percent: z.number().optional(),
});

const diffObjectSchema = z.object({
  sections: z.array(diffSectionSchema).default([]),
  symbols: z.array(diffSymbolSchema).default([]),
});

/** objdiff's DiffResult: `left` is the target object and `right` the base. */
export const objdiffDiffResultSchema = z.object({
  left: diffObjectSchema.optional(),
  right: diffObjectSchema.optional(),
});

/** One instruction row as objdiff aligns it across the two objects. */
export const objdiffInstructionRowSchema = z.object({
  diff_kind: z.string().optional(),
  instruction: z
    .object({
      address: uint64Schema.optional(),
      formatted: z.string().optional(),
    })
    .optional(),
});

/** objdiff's Measures; a figure that is zero is absent from the JSON. */
const measuresSchema = z.object({
  fuzzy_match_percent: z.number().default(0),
  total_code: uint64Schema.default("0"),
  matched_code: uint64Schema.default("0"),
  matched_code_percent: z.number().default(0),
  total_data: uint64Schema.default("0"),
  matched_data: uint64Schema.default("0"),
  matched_data_percent: z.number().default(0),
  total_functions: z.int().nonnegative().default(0),
  matched_functions: z.int().nonnegative().default(0),
  matched_functions_percent: z.number().default(0),
  complete_code_percent: z.number().default(0),
  complete_data_percent: z.number().default(0),
  total_units: z.int().nonnegative().default(0),
});
export type ObjdiffMeasures = z.output<typeof measuresSchema>;

/** objdiff's Report: project measures and one entry per unit. */
export const objdiffReportSchema = z.object({
  measures: measuresSchema.default(() => measuresSchema.parse({})),
  units: z
    .array(
      z.object({
        name: z.string(),
        measures: measuresSchema.default(() => measuresSchema.parse({})),
      }),
    )
    .default([]),
});

/** objdiff's Changes: the two project measures and the units that differ. */
export const objdiffChangesSchema = z.object({
  from: measuresSchema.default(() => measuresSchema.parse({})),
  to: measuresSchema.default(() => measuresSchema.parse({})),
  units: z
    .array(
      z.object({
        name: z.string(),
        from: measuresSchema.optional(),
        to: measuresSchema.optional(),
      }),
    )
    .default([]),
});

/** What REA calls a symbol's kind; objdiff's SYMBOL_ prefix is dropped. */
export const objdiffSymbolKind = (
  kind: string | undefined,
): "function" | "object" | "section" | "unknown" => {
  switch (kind) {
    case "SYMBOL_FUNCTION":
      return "function";
    case "SYMBOL_OBJECT":
      return "object";
    case "SYMBOL_SECTION":
      return "section";
    default:
      return "unknown";
  }
};

/** One compared symbol: the target's and the base's view of the same name. */
export interface ObjdiffSymbolRow {
  readonly name: string;
  readonly demangled_name: string | null;
  readonly kind: ReturnType<typeof objdiffSymbolKind>;
  readonly in_target: boolean;
  readonly in_base: boolean;
  readonly target_size: string | null;
  readonly base_size: string | null;
  readonly match_percent: number | null;
}

/**
 * Pair the two sides' symbols into rows, section symbols excluded, worst
 * first: a symbol the base lacks, then one only the base has, then ascending
 * match percent. objdiff pairs by name and records the pairing as each
 * symbol's target_symbol index into the other side. Ties keep objdiff's order.
 */
export const objdiffSymbolRows = (
  result: z.output<typeof objdiffDiffResultSchema>,
): readonly ObjdiffSymbolRow[] => {
  // A side objdiff omitted has no symbols; it is not an empty object.
  const target = result.left === undefined ? [] : result.left.symbols;
  const base = result.right === undefined ? [] : result.right.symbols;
  const pairedBase = new Set<number>();
  const rows: { readonly row: ObjdiffSymbolRow; readonly order: number }[] = [];
  const row = (
    left: (typeof target)[number] | undefined,
    right: (typeof base)[number] | undefined,
  ): ObjdiffSymbolRow => {
    const named = left ?? right;
    return {
      name: named?.name ?? "",
      demangled_name: named?.demangled_name ?? null,
      kind: objdiffSymbolKind(named?.kind),
      in_target: left !== undefined,
      in_base: right !== undefined,
      target_size: left === undefined ? null : (left.size ?? "0"),
      base_size: right === undefined ? null : (right.size ?? "0"),
      match_percent: left?.match_percent ?? right?.match_percent ?? null,
    };
  };
  for (const [index, left] of target.entries()) {
    const paired =
      left.target_symbol === undefined ? undefined : base[left.target_symbol];
    if (left.target_symbol !== undefined && paired !== undefined)
      pairedBase.add(left.target_symbol);
    rows.push({ row: row(left, paired), order: index });
  }
  for (const [index, right] of base.entries())
    if (!pairedBase.has(index))
      rows.push({ row: row(undefined, right), order: target.length + index });
  const rank = ({ in_target, in_base, match_percent }: ObjdiffSymbolRow) =>
    !in_base ? -2 : !in_target ? -1 : (match_percent ?? 0);
  return rows
    .filter(({ row: { kind } }) => kind !== "section")
    .sort((a, b) => rank(a.row) - rank(b.row) || a.order - b.order)
    .map(({ row }) => row);
};

/** `DIFF_REPLACE` as `replace`; an omitted kind is objdiff's zero value, `none`. */
export const objdiffDiffKind = (kind: string | undefined): string =>
  (kind ?? "DIFF_NONE").replace(/^DIFF_/u, "").toLowerCase();
