import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { copyFile, mkdir, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { toolContract } from "../dist/contracts/toolContracts.js";
import { ArtifactResourceScope } from "../dist/resources/ArtifactResourceScope.js";
import { completeEvidenceClient } from "./lib/complete-evidence.mjs";
import { requireMcpOutput } from "./lib/mcp-verifier-results.mjs";
import { hashVerifierFile } from "./lib/verifier-file-resources.mjs";
import {
  VerifierFixture,
  withVerifierFixture,
} from "./lib/verifier-fixture.mjs";

const args = process.argv.slice(2);
if (args.includes("--help") || args.includes("-h")) {
  console.log(
    "Usage: npm run verify:objdiff\nRequires objdiff-cli (REA_OBJDIFF_COMMAND or PATH) and clang with the mipsel-linux-gnu and x86_64 targets (REA_CLANG or PATH). Builds its object fixtures at run time.",
  );
  process.exit(0);
}
if (args.length > 0) throw new Error("verify:objdiff takes no arguments");

const objdiff = process.env.REA_OBJDIFF_COMMAND ?? "objdiff-cli";
const clang = process.env.REA_CLANG ?? "clang";
const execute = promisify(execFile);

/** Run a prerequisite command; a missing one names the lane that needs it. */
const prerequisite = async (command, commandArguments, what) => {
  try {
    return await execute(command, commandArguments, { timeout: 120_000 });
  } catch (cause) {
    throw new Error(
      `verify:objdiff needs ${what}, but ${command} ${commandArguments.join(" ")} failed: ${cause instanceof Error ? cause.message : String(cause)}`,
      { cause },
    );
  }
};
const banner = (
  await prerequisite(
    objdiff,
    ["--version"],
    "objdiff-cli (set REA_OBJDIFF_COMMAND or put it on PATH)",
  )
).stdout.trim();
assert.match(banner, /^objdiff-cli \d/u, `Unexpected banner: ${banner}`);
console.log(`[ok] ${banner}`);

// Two sources that differ in one function: add_clamp compiles identically
// either way, scale does not.
const SOURCE_A =
  "int add_clamp(int a, int b) { int s = a + b; if (s > 255) s = 255; return s; }\nint scale(int x) { return x * 3; }\n";
const SOURCE_B =
  "int add_clamp(int a, int b) { int s = a + b; if (s >= 256) s = 255; return s; }\nint scale(int x) { return x + x + x + 1; }\n";

const fixture = await VerifierFixture.open({
  prefix: "rea-objdiff-verifier-",
  private: false,
});
const root = fixture.path;
const resources = new ArtifactResourceScope();
const environment = Object.fromEntries(
  Object.entries(process.env).filter(([, value]) => typeof value === "string"),
);
Object.assign(environment, {
  REA_OBJDIFF_COMMAND: objdiff,
  TMPDIR: root,
  TMP: root,
  TEMP: root,
});
const entrypoint = resolve("scripts/rea.mjs");
const client = completeEvidenceClient(
  new Client({ name: "objdiff-real-verifier", version: "1" }),
);
const transport = new StdioClientTransport({
  command: process.execPath,
  args: [entrypoint, "mcp"],
  env: environment,
  stderr: "pipe",
});
transport.stderr?.resume();
fixture.releaseAfter(() => client.close());
fixture.releaseAfter(() => transport.close());
fixture.releaseAfter(() => resources.close());

const compile = async (target, source, output, flags = []) => {
  const sourcePath = join(root, `${output}.c`);
  await writeFile(sourcePath, source);
  const objectPath = join(root, output);
  await prerequisite(
    clang,
    ["--target=" + target, ...flags, "-O2", "-c", sourcePath, "-o", objectPath],
    `clang with the ${target} target`,
  );
  return objectPath;
};
const mips = ["-march=mips3", "-mabi=32", "-fno-pic", "-mno-abicalls"];

const callTool = async (name, input) => {
  const response = await client.callTool(
    { name, arguments: input },
    { timeout: 360_000 },
  );
  return requireMcpOutput(response, name, toolContract(name));
};
const objdiffOutput = async (input) => {
  const evidence = await callTool("diff_objects_with_objdiff", input);
  const result = evidence.normalized_result;
  return {
    evidence,
    result,
    json: result.exit_code === 0 ? JSON.parse(result.stdout) : undefined,
  };
};
/** Match percent by symbol name on one side of objdiff's diff JSON. */
const percents = (side) =>
  Object.fromEntries(
    side.symbols
      .filter((symbol) => symbol.kind === "SYMBOL_FUNCTION")
      .map((symbol) => [symbol.name, symbol.match_percent]),
  );

await withVerifierFixture(fixture, async () => {
  await client.connect(transport);

  const targetA = await compile("mipsel-linux-gnu", SOURCE_A, "a.o", mips);
  const baseB = await compile("mipsel-linux-gnu", SOURCE_B, "b.o", mips);
  const baseA = await compile("mipsel-linux-gnu", SOURCE_A, "a_copy.o", mips);
  const digestA = await hashVerifierFile(targetA, resources);
  const digestB = await hashVerifierFile(baseB, resources);

  // MIPS: one function matches, one does not, and the options pass through.
  const pair = await objdiffOutput({
    operation: "diff",
    target_path: targetA,
    base_path: baseB,
    options: { "mips.instrCategory": "r5900" },
  });
  assert.equal(pair.result.exit_code, 0, pair.result.stderr);
  assert.equal(pair.result.completion_status, "complete");
  assert.deepEqual(pair.result.stderr, "");
  assert.equal(pair.evidence.provider.name, "objdiff command");
  assert.match(pair.evidence.provider.version ?? "", /^\d+\.\d+/u);
  const pairPercents = percents(pair.json.left);
  assert.equal(pairPercents.add_clamp, 100);
  assert.ok(
    pairPercents.scale > 0 && pairPercents.scale < 100,
    `scale should partly match: ${String(pairPercents.scale)}`,
  );
  assert.deepEqual(percents(pair.json.right), pairPercents);
  const secondary = pair.evidence.parameters.secondary_artifacts;
  assert.equal(secondary.length, 1);
  assert.equal(secondary[0].role, "base");
  assert.equal(secondary[0].sha256, digestB.sha256);
  assert.equal(secondary[0].sha256_after, digestB.sha256);
  assert.equal(secondary[0].changed, false);
  assert.equal(pair.evidence.subject.identity.sha256, digestA.sha256);
  assert.equal(pair.result.artifact_changed, false);
  assert.ok(
    pair.evidence.parameters.command_arguments.includes(
      "mips.instrCategory=r5900",
    ),
  );
  console.log(
    `[ok] MIPS diff: add_clamp ${pairPercents.add_clamp}%, scale ${pairPercents.scale}%`,
  );

  // The same source twice matches completely.
  const same = await objdiffOutput({
    operation: "diff",
    target_path: targetA,
    base_path: baseA,
  });
  assert.ok(
    Object.values(percents(same.json.left)).every((percent) => percent === 100),
  );
  console.log("[ok] byte-identical sources match 100%");

  // A target alone is listed with no pairing.
  const alone = await objdiffOutput({
    operation: "diff",
    target_path: targetA,
  });
  assert.ok(
    alone.json.left.symbols.every(
      (symbol) => symbol.match_percent === undefined,
    ),
  );
  assert.equal(alone.evidence.parameters.secondary_artifacts, undefined);
  console.log("[ok] target-only listing carries no match percent");

  // objdiff refuses a setting value it does not know; REA records the refusal.
  const bogus = await objdiffOutput({
    operation: "diff",
    target_path: targetA,
    base_path: baseB,
    options: { "mips.instrCategory": "bogus" },
  });
  assert.equal(bogus.result.exit_code, 1);
  assert.equal(bogus.result.completion_status, "rejected");
  assert.equal(bogus.result.refusal.reason, "invalid_option");
  assert.match(bogus.result.stderr, /Invalid value for/u);
  assert.doesNotMatch(bogus.result.stderr, /stack backtrace/u);
  console.log("[ok] a bad option value is a recorded refusal");

  // A linked executable is not an object.
  const program = join(root, "program");
  await prerequisite(
    clang,
    [join(root, "a.o.c"), "-O2", "-shared", "-fPIC", "-o", program],
    "a host clang that links a shared object",
  );
  const linked = await objdiffOutput({
    operation: "diff",
    target_path: program,
    base_path: program,
  });
  assert.notEqual(linked.result.exit_code, 0);
  console.log("[ok] a linked file is refused by objdiff, not diffed");

  // A missing base is an input error that names the field.
  const missing = await client.callTool(
    {
      name: "diff_objects_with_objdiff",
      arguments: {
        operation: "diff",
        target_path: targetA,
        base_path: join(root, "absent.o"),
      },
    },
    { timeout: 120_000 },
  );
  assert.equal(missing.isError, true);
  assert.match(JSON.stringify(missing), /base_path/u);
  console.log("[ok] a missing base_path is reported by field");

  // x86-64 ELF and COFF objects.
  for (const [label, target, flags, extension] of [
    ["x86-64 ELF", "x86_64-linux-gnu", ["-fno-pic"], "elf.o"],
    ["x86-64 COFF", "x86_64-pc-windows-msvc", [], "coff.obj"],
  ]) {
    const left = await compile(target, SOURCE_A, `a.${extension}`, flags);
    const right = await compile(target, SOURCE_B, `b.${extension}`, flags);
    const diff = await objdiffOutput({
      operation: "diff",
      target_path: left,
      base_path: right,
    });
    const found = percents(diff.json.left);
    assert.equal(found.add_clamp, 100, label);
    assert.ok(found.scale < 100, label);
    console.log(`[ok] ${label}: add_clamp 100%, scale ${found.scale}%`);
  }

  // A two-unit project: objects must exist before objdiff reads them.
  const project = join(root, "project");
  for (const directory of ["target", "base"])
    await mkdir(join(project, directory), { recursive: true });
  await copyFile(targetA, join(project, "target", "u1.o"));
  await copyFile(baseB, join(project, "base", "u1.o"));
  await copyFile(targetA, join(project, "target", "u2.o"));
  await copyFile(baseA, join(project, "base", "u2.o"));
  await writeFile(
    join(project, "objdiff.json"),
    JSON.stringify({
      build_base: false,
      units: [
        {
          name: "u1",
          target_path: "target/u1.o",
          base_path: "base/u1.o",
        },
        {
          name: "u2",
          target_path: "target/u2.o",
          base_path: "base/u2.o",
        },
      ],
    }),
  );
  const projectDiff = await objdiffOutput({
    operation: "project_diff",
    project_dir: project,
    unit: "u1",
  });
  assert.deepEqual(percents(projectDiff.json.left), pairPercents);
  assert.equal(
    projectDiff.evidence.subject.local_path,
    join(project, "objdiff.json"),
  );
  console.log("[ok] project_diff of u1 equals the object pair's diff");

  const first = await objdiffOutput({
    operation: "report",
    project_dir: project,
  });
  assert.equal(first.json.measures.total_functions, 4);
  assert.equal(first.json.measures.matched_functions, 3);
  assert.equal(first.json.units.length, 2);
  console.log(
    `[ok] report: ${first.json.measures.matched_functions} of ${first.json.measures.total_functions} functions matched`,
  );

  // The same project after the base is fixed: the reports differ.
  const reportBefore = join(root, "report_before.json");
  const reportAfter = join(root, "report_after.json");
  await writeFile(reportBefore, first.result.stdout);
  await copyFile(baseA, join(project, "base", "u1.o"));
  const second = await objdiffOutput({
    operation: "report",
    project_dir: project,
  });
  assert.equal(second.json.measures.matched_functions, 4);
  await writeFile(reportAfter, second.result.stdout);
  const changes = await objdiffOutput({
    operation: "report_changes",
    previous_report_path: reportBefore,
    current_report_path: reportAfter,
  });
  assert.equal(changes.json.units.length, 1);
  assert.equal(changes.json.units[0].name, "u1");
  assert.equal(
    changes.evidence.parameters.secondary_artifacts[0].role,
    "previous_report",
  );
  console.log("[ok] report_changes names the one unit that improved");

  // The retained summary and the pages behind it.
  await copyFile(baseB, join(project, "base", "u1.o"));
  const summary = await callTool("diff_objects_with_objdiff", {
    operation: "diff",
    target_path: targetA,
    base_path: baseB,
    detail: "summary",
  });
  assert.equal(summary.normalized_result.kind, "summary");
  const facts = summary.normalized_result.summary.objdiff;
  assert.equal(facts.kind, "diff");
  assert.equal(facts.fully_matched_count, 1);
  assert.equal(facts.partially_matched_count, 1);
  assert.equal(facts.symbols[0].name, "scale");
  const parent = summary.normalized_result.parent_evidence_id;
  const symbols = await callTool("inspect_analysis_view", {
    source: { kind: "retained-evidence", evidence_id: parent },
    view: { kind: "objdiff", collection: "symbols", limit: 1 },
  });
  assert.equal(symbols.normalized_result.items.length, 1);
  assert.equal(symbols.normalized_result.items[0].name, "scale");
  assert.equal(symbols.normalized_result.coverage.next_offset, 1);
  const rows = await callTool("inspect_analysis_view", {
    source: { kind: "retained-evidence", evidence_id: parent },
    view: { kind: "objdiff", collection: "instructions", symbol: "scale" },
  });
  assert.ok(
    rows.normalized_result.items.some((row) => row.diff_kind !== "none"),
  );
  assert.ok(
    rows.normalized_result.items.some(
      (row) => row.target !== null && row.base !== null,
    ),
  );
  console.log(
    `[ok] summary, symbols page and ${rows.normalized_result.items.length} aligned instruction rows of scale`,
  );

  // The command-line twin reads the same bytes as the MCP tool.
  const { stdout } = await execute(
    process.execPath,
    [
      entrypoint,
      "diff-objects-with-objdiff",
      "diff",
      "--target-path",
      targetA,
      "--base-path",
      baseB,
      "--options",
      '{"mips.instrCategory":"r5900"}',
      "--detail",
      "complete",
      "--json",
    ],
    { env: environment, timeout: 360_000, maxBuffer: 64 * 1024 * 1024 },
  );
  const cli = toolContract("diff_objects_with_objdiff").outputSchema.parse(
    JSON.parse(stdout),
  );
  assert.equal(cli.normalized_result.stdout, pair.result.stdout);
  console.log("[ok] CLI and MCP Evidence agree");

  // Nothing the run read changed.
  assert.deepEqual(await hashVerifierFile(targetA, resources), digestA);
  assert.deepEqual(await hashVerifierFile(baseB, resources), digestB);
});
console.log("All asserted objdiff CLI/MCP checks passed");
