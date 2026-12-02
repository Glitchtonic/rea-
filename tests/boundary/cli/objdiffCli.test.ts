import { chmod, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { expect } from "vitest";

import { analysisErrorProjectionSchema } from "../../../src/domain/analysisErrorProjectionSchema.js";
import { REVERSE_ENGINEERING_TOOL_CONTRACTS } from "../../../src/contracts/reverseEngineeringToolContracts.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { cliTest } from "../../support/cli/cliFixture.js";

/** A stand-in objdiff-cli: the version banner, or its own argv as the output. */
const writeProvider = async (root: string): Promise<string> => {
  const provider = join(root, "argv-objdiff");
  await writeFile(
    provider,
    `#!${process.execPath}\nconst argv = process.argv.slice(2);\nprocess.stdout.write(argv[0] === "--version" ? "objdiff-cli 3.8.3\\n" : JSON.stringify(argv));\n`,
  );
  await chmod(provider, 0o755);
  return provider;
};

cliTest(
  "reports missing and directory objdiff inputs by the field that named them",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-objdiff-invalid-input-");
    const present = join(root, "present.o");
    await writeFile(present, "object");
    const provider = await writeProvider(root);
    const missing = join(root, "missing.o");

    for (const [targetPath, basePath, field, expectedReason] of [
      [missing, present, "targetPath", "not found"],
      [root, present, "targetPath", "not a regular file"],
      [present, missing, "basePath", "not found"],
      [present, root, "basePath", "not a regular file"],
    ] as const) {
      const result = await cli.run({
        arguments: [
          "diff-objects-with-objdiff",
          "diff",
          "--target-path",
          targetPath,
          "--base-path",
          basePath,
          "--format",
          "json",
        ],
        cwd: root,
        environment: { REA_OBJDIFF_COMMAND: provider },
      });
      expect(result.exitCode, result.stderr).toBe(1);
      expect(analysisErrorProjectionSchema.safeParse(result.json).success).toBe(
        true,
      );
      expect(result.json).toMatchObject({
        code: "invalid_request",
        category: "invalid_input",
        retryable: false,
        details: {
          operation: "diff_objects_with_objdiff",
          issues: [
            {
              path: [field],
              reason: "invalid_value",
              message: expect.stringContaining(expectedReason),
            },
          ],
        },
      });
    }
  },
);

cliTest(
  "passes one-shot argv and absolute paths to objdiff and binds both objects",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-objdiff-argv-");
    const provider = await writeProvider(root);
    await writeFile(join(root, "target.o"), "target object");
    await writeFile(join(root, "base.o"), "base object");
    const result = await cli.run({
      arguments: [
        "diff-objects-with-objdiff",
        "diff",
        "--target-path",
        "target.o",
        "--base-path",
        "base.o",
        "--options",
        '{"mips.instrCategory":"r5900"}',
        "--detail",
        "complete",
        "--format",
        "json",
      ],
      cwd: root,
      environment: { REA_OBJDIFF_COMMAND: provider },
    });
    expect(result.exitCode, result.stderr).toBe(0);
    const contract = REVERSE_ENGINEERING_TOOL_CONTRACTS.find(
      (candidate) => candidate.name === "diff_objects_with_objdiff",
    );
    if (contract === undefined)
      throw new Error("diff_objects_with_objdiff contract is missing");
    const evidence = contract.outputSchema.parse(result.json);
    const argv = [
      "diff",
      "-1",
      join(root, "target.o"),
      "-2",
      join(root, "base.o"),
      "-o",
      "-",
      "--format",
      "json",
      "-c",
      "mips.instrCategory=r5900",
    ];
    const observed = evidence.normalized_result;
    if (!("stdout" in observed))
      throw new Error("Expected the complete command observation");
    expect(JSON.parse(observed.stdout)).toEqual(argv);
    expect(evidence.provider).toMatchObject({
      id: "objdiff.command",
      version: "3.8.3",
    });
    expect(evidence.parameters).toMatchObject({
      operation: "diff",
      options: { "mips.instrCategory": "r5900" },
      secondary_artifacts: [
        { role: "base", path: join(root, "base.o"), changed: false },
      ],
      command_arguments: argv,
    });
  },
);

cliTest(
  "refuses an option key outside the allowlist before launching objdiff",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-objdiff-bad-option-");
    const provider = await writeProvider(root);
    await writeFile(join(root, "target.o"), "target object");
    const result = await cli.run({
      arguments: [
        "diff-objects-with-objdiff",
        "diff",
        "--target-path",
        "target.o",
        "--options",
        '{"build.command":"make"}',
        "--format",
        "json",
      ],
      cwd: root,
      environment: { REA_OBJDIFF_COMMAND: provider },
    });
    expect(result.exitCode).toBe(1);
    expect(result.json).toMatchObject({ code: expect.any(String) });
    expect(JSON.stringify(result.json)).toContain("build.command");
  },
);
