import { expect, it } from "vitest";
import { createEvidence, type Evidence } from "../../src/domain/evidence.js";
import { inspectAnalysisView } from "../../src/application/analysisView/AnalysisViewService.js";

const PROVIDER = {
  id: "objdiff.command",
  name: "objdiff command",
  version: "3.8.3",
};
const TARGET = {
  path: "/work/target.o",
  sha256: "a".repeat(64),
  format: "elf",
  architecture: "x86_64",
} as const;

const instruction = (address: string, formatted: string) => ({
  instruction: { address, size: 4, formatted },
});

const diffOutput = {
  left: {
    symbols: [
      {
        name: "exact",
        kind: "SYMBOL_FUNCTION",
        size: "8",
        target_symbol: 0,
        match_percent: 100,
      },
      {
        name: "scale",
        kind: "SYMBOL_FUNCTION",
        size: "12",
        target_symbol: 1,
        match_percent: 45,
        instructions: [
          {
            ...instruction("0", "sll at, a0, 1"),
            diff_kind: "DIFF_ARG_MISMATCH",
          },
          { diff_kind: "DIFF_INSERT" },
          instruction("4", "jr ra"),
        ],
      },
      { name: "missing_in_base", kind: "SYMBOL_FUNCTION", size: "4" },
      { name: "[.data-0]", kind: "SYMBOL_SECTION" },
    ],
  },
  right: {
    symbols: [
      {
        name: "exact",
        kind: "SYMBOL_FUNCTION",
        size: "8",
        target_symbol: 0,
        match_percent: 100,
      },
      {
        name: "scale",
        kind: "SYMBOL_FUNCTION",
        size: "16",
        target_symbol: 1,
        match_percent: 45,
        instructions: [
          {
            ...instruction("0", "sll at, a0, 2"),
            diff_kind: "DIFF_ARG_MISMATCH",
          },
          { ...instruction("4", "addu at, at, a0"), diff_kind: "DIFF_INSERT" },
          instruction("8", "jr ra"),
        ],
      },
      { name: "only_in_base", kind: "SYMBOL_FUNCTION", size: "8" },
    ],
  },
};

const observation = (
  stdout: string,
  overrides: Record<string, unknown> = {},
) => ({
  stdout,
  stderr: "",
  exit_code: 0,
  signal: null,
  output_truncated: false,
  completion_status: "complete",
  artifact_sha256_after: TARGET.sha256,
  artifact_changed: false,
  ...overrides,
});

const parentOf = (
  operation: string,
  stdout: string,
  overrides: Record<string, unknown> = {},
): Evidence => {
  const result = observation(stdout, overrides);
  return createEvidence(TARGET, PROVIDER, {
    operation: "diff_objects_with_objdiff",
    parameters: { operation, target_path: TARGET.path },
    result,
    rawResult: result,
  });
};

const view = async (parent: Evidence, selection: Record<string, unknown>) =>
  inspectAnalysisView({
    source: { kind: "inline", evidence: parent },
    view: selection,
  });

const normalized = (evidence: Evidence) =>
  evidence.normalized_result as Record<string, any>;

it("summarizes a diff with counts and the worst symbols, without the output text", async () => {
  const parent = parentOf("diff", JSON.stringify(diffOutput));
  const result = await view(parent, { kind: "summary" });
  if (!result.ok) throw result.error;
  const summary = normalized(result.value).summary;
  expect(summary).not.toHaveProperty("stdout");
  expect(summary.available_counts.stdout_utf16_units).toBe(
    JSON.stringify(diffOutput).length,
  );
  expect(summary.objdiff).toMatchObject({
    kind: "diff",
    target_symbol_count: 4,
    base_symbol_count: 3,
    compared_symbol_count: 4,
    fully_matched_count: 1,
    partially_matched_count: 1,
    missing_from_base_count: 1,
    only_in_base_count: 1,
    omitted_symbol_count: 0,
  });
  expect(summary.objdiff.symbols.map((s: { name: string }) => s.name)).toEqual([
    "missing_in_base",
    "only_in_base",
    "scale",
    "exact",
  ]);
});

it("pages symbols and reports where the next page starts", async () => {
  const parent = parentOf("diff", JSON.stringify(diffOutput));
  const first = await view(parent, {
    kind: "objdiff",
    collection: "symbols",
    limit: 3,
  });
  if (!first.ok) throw first.error;
  expect(normalized(first.value).items).toHaveLength(3);
  expect(normalized(first.value).coverage).toMatchObject({ next_offset: 3 });
  expect(normalized(first.value).source_provider).toMatchObject({
    id: "objdiff.command",
  });
  const second = await view(parent, {
    kind: "objdiff",
    collection: "symbols",
    offset: 3,
    limit: 3,
  });
  if (!second.ok) throw second.error;
  expect(
    normalized(second.value).items.map((s: { name: string }) => s.name),
  ).toEqual(["exact"]);
});

it("aligns the instruction rows of one symbol across the two objects", async () => {
  const parent = parentOf("diff", JSON.stringify(diffOutput));
  const result = await view(parent, {
    kind: "objdiff",
    collection: "instructions",
    symbol: "scale",
  });
  if (!result.ok) throw result.error;
  expect(normalized(result.value).items).toEqual([
    {
      row: 0,
      diff_kind: "arg_mismatch",
      target: { address: "0", text: "sll at, a0, 1" },
      base: { address: "0", text: "sll at, a0, 2" },
    },
    {
      row: 1,
      diff_kind: "insert",
      target: null,
      base: { address: "4", text: "addu at, at, a0" },
    },
    {
      row: 2,
      diff_kind: "none",
      target: { address: "4", text: "jr ra" },
      base: { address: "8", text: "jr ra" },
    },
  ]);
});

it.each([
  [{ kind: "objdiff", collection: "instructions" }, /exact symbol name/u],
  [
    { kind: "objdiff", collection: "symbols", symbol: "scale" },
    /selects only the instructions/u,
  ],
  [{ kind: "objdiff", collection: "units" }, /reads a report result/u],
  [{ kind: "objdiff", collection: "changed_units" }, /report_changes/u],
])(
  "refuses the page %j that does not fit a diff",
  async (selection, message) => {
    const parent = parentOf("diff", JSON.stringify(diffOutput));
    const result = await view(parent, selection);
    expect(result.ok).toBe(false);
    expect(JSON.stringify(result)).toMatch(message);
  },
);

it("refuses a symbol the retained output does not contain", async () => {
  const parent = parentOf("diff", JSON.stringify(diffOutput));
  const result = await view(parent, {
    kind: "objdiff",
    collection: "instructions",
    symbol: "nope",
  });
  expect(result.ok).toBe(false);
});

it("summarizes and pages a report by worst unit first", async () => {
  const measure = (fuzzy: number) => ({
    fuzzy_match_percent: fuzzy,
    total_functions: 2,
    matched_functions: fuzzy === 100 ? 2 : 0,
  });
  const report = {
    measures: measure(60),
    units: [
      { name: "best", measures: measure(100) },
      { name: "worst", measures: measure(20) },
    ],
  };
  const parent = parentOf("report", JSON.stringify(report));
  const summary = await view(parent, { kind: "summary" });
  if (!summary.ok) throw summary.error;
  expect(normalized(summary.value).summary.objdiff).toMatchObject({
    kind: "report",
    unit_count: 2,
    measures: { fuzzy_match_percent: 60 },
  });
  const page = await view(parent, { kind: "objdiff", collection: "units" });
  if (!page.ok) throw page.error;
  expect(
    normalized(page.value).items.map((u: { name: string }) => u.name),
  ).toEqual(["worst", "best"]);
});

it("summarizes and pages the units a report_changes result changed", async () => {
  const changes = {
    from: { fuzzy_match_percent: 10 },
    to: { fuzzy_match_percent: 20 },
    units: [
      {
        name: "u1",
        from: { fuzzy_match_percent: 10 },
        to: { fuzzy_match_percent: 20 },
      },
      { name: "new", to: { fuzzy_match_percent: 5 } },
    ],
  };
  const parent = parentOf("report_changes", JSON.stringify(changes));
  const summary = await view(parent, { kind: "summary" });
  if (!summary.ok) throw summary.error;
  expect(normalized(summary.value).summary.objdiff).toMatchObject({
    kind: "report_changes",
    changed_unit_count: 2,
  });
  const page = await view(parent, {
    kind: "objdiff",
    collection: "changed_units",
  });
  if (!page.ok) throw page.error;
  expect(normalized(page.value).items[1]).toMatchObject({
    name: "new",
    from: null,
    to: { fuzzy_match_percent: 5 },
  });
});

it.each([
  ["a non-JSON stdout", parentOf("diff", "Failed: nope\n")],
  [
    "a refused command",
    parentOf("diff", "", { completion_status: "rejected", exit_code: 1 }),
  ],
  ["the version banner", parentOf("version", "objdiff-cli 3.8.3\n")],
])("reports %s as unparsed and refuses to page it", async (_name, parent) => {
  const summary = await view(parent, { kind: "summary" });
  if (!summary.ok) throw summary.error;
  expect(normalized(summary.value).summary.objdiff.kind).toBe("unparsed");
  const page = await view(parent, { kind: "objdiff", collection: "symbols" });
  expect(page.ok).toBe(false);
});

it("refuses an objdiff page of Evidence from another producer", async () => {
  const parent = createEvidence(
    TARGET,
    { id: "gnu.objdump", name: "GNU objdump", version: null },
    {
      operation: "inspect_with_objdump",
      parameters: { path: TARGET.path, operation: "symbols" },
      result: observation("x"),
      rawResult: observation("x"),
    },
  );
  const result = await view(parent, { kind: "objdiff", collection: "symbols" });
  expect(result.ok).toBe(false);
});

it("refuses a retained observation whose change flag conflicts with its digests", async () => {
  const parent = parentOf("diff", JSON.stringify(diffOutput), {
    artifact_sha256_after: "b".repeat(64),
    artifact_changed: false,
  });
  const result = await view(parent, { kind: "summary" });
  expect(result.ok).toBe(false);
});
