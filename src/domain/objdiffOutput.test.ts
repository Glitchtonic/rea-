import { expect, it } from "vitest";
import {
  objdiffChangesSchema,
  objdiffDiffKind,
  objdiffDiffResultSchema,
  objdiffReportSchema,
  objdiffSymbolKind,
  objdiffSymbolRows,
} from "./objdiffOutput.js";

const sym = (
  name: string,
  rest: Record<string, unknown> = {},
): Record<string, unknown> => ({
  name,
  kind: "SYMBOL_FUNCTION",
  size: "8",
  ...rest,
});

it("pairs symbols by objdiff's target_symbol index, worst first, sections excluded", () => {
  const result = objdiffDiffResultSchema.parse({
    left: {
      symbols: [
        sym("good", { target_symbol: 0, match_percent: 100 }),
        sym("bad", { target_symbol: 1, match_percent: 12.5 }),
        sym("absent_in_base"),
        sym("[.data-0]", { kind: "SYMBOL_SECTION" }),
      ],
    },
    right: {
      symbols: [
        sym("good", { target_symbol: 0, match_percent: 100 }),
        sym("bad", { target_symbol: 1, match_percent: 12.5, size: "16" }),
        sym("only_in_base"),
        sym("[.data-0]", { kind: "SYMBOL_SECTION" }),
      ],
    },
  });
  const rows = objdiffSymbolRows(result);
  expect(rows.map((row) => row.name)).toEqual([
    "absent_in_base",
    "only_in_base",
    "bad",
    "good",
  ]);
  const bad = rows.find((row) => row.name === "bad");
  expect(bad).toMatchObject({
    in_target: true,
    in_base: true,
    target_size: "8",
    base_size: "16",
    match_percent: 12.5,
  });
  expect(rows.find((row) => row.name === "absent_in_base")).toMatchObject({
    in_target: true,
    in_base: false,
    base_size: null,
    match_percent: null,
  });
  expect(rows.find((row) => row.name === "only_in_base")).toMatchObject({
    in_target: false,
    in_base: true,
    target_size: null,
  });
});

it("lists a target alone without inventing a pairing or a percent", () => {
  const rows = objdiffSymbolRows(
    objdiffDiffResultSchema.parse({
      left: { symbols: [sym("alone"), sym("also")] },
    }),
  );
  expect(rows.map((row) => row.name)).toEqual(["alone", "also"]);
  for (const row of rows) {
    expect(row).toMatchObject({
      in_target: true,
      in_base: false,
      match_percent: null,
    });
  }
});

it("keeps a zero size and a missing size distinct from an absent symbol", () => {
  const [row] = objdiffSymbolRows(
    objdiffDiffResultSchema.parse({
      left: { symbols: [{ name: "zero", kind: "SYMBOL_OBJECT" }] },
    }),
  );
  expect(row).toMatchObject({ kind: "object", target_size: "0" });
});

it("drops unknown members and ignores a stale target_symbol index", () => {
  const result = objdiffDiffResultSchema.parse({
    left: {
      extra: 1,
      symbols: [sym("stale", { target_symbol: 9, flags: { global: true } })],
    },
    right: { symbols: [] },
  });
  expect(objdiffSymbolRows(result)).toMatchObject([
    { name: "stale", in_target: true, in_base: false },
  ]);
});

it("names objdiff's symbol and diff kinds", () => {
  expect(objdiffSymbolKind("SYMBOL_FUNCTION")).toBe("function");
  expect(objdiffSymbolKind("SYMBOL_OBJECT")).toBe("object");
  expect(objdiffSymbolKind("SYMBOL_SECTION")).toBe("section");
  expect(objdiffSymbolKind(undefined)).toBe("unknown");
  expect(objdiffSymbolKind("SYMBOL_UNKNOWN")).toBe("unknown");
  expect(objdiffDiffKind("DIFF_ARG_MISMATCH")).toBe("arg_mismatch");
  expect(objdiffDiffKind(undefined)).toBe("none");
});

it("reads protobuf JSON where zero measures are omitted and 64-bit integers are strings", () => {
  const report = objdiffReportSchema.parse({
    measures: { fuzzy_match_percent: 50, total_code: "100", total_units: 2 },
    units: [{ name: "u1" }],
  });
  expect(report.measures).toMatchObject({
    fuzzy_match_percent: 50,
    total_code: "100",
    matched_code: "0",
    total_functions: 0,
  });
  expect(report.units[0]?.measures.total_units).toBe(0);
  expect(objdiffReportSchema.parse({}).units).toEqual([]);
  expect(
    objdiffReportSchema.safeParse({ measures: { total_code: "-1" } }).success,
  ).toBe(false);
  expect(
    objdiffReportSchema.parse({ measures: { total_code: 7 } }).measures
      .total_code,
  ).toBe("7");
});

it("reads a changes report whose unit has only one side", () => {
  const changes = objdiffChangesSchema.parse({
    from: { fuzzy_match_percent: 10 },
    to: { fuzzy_match_percent: 20 },
    units: [{ name: "added", to: { fuzzy_match_percent: 20 } }],
  });
  expect(changes.units[0]?.from).toBeUndefined();
  expect(changes.units[0]?.to?.fuzzy_match_percent).toBe(20);
});
