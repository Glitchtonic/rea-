import { createHash } from "node:crypto";
import { writeFileSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it, vi } from "vitest";

import { objdiffInputSchema } from "../../src/domain/objdiff.js";
import {
  objdiffCommand,
  objdiffCommandLimitations,
  objdiffCommandRejection,
  identifyObjdiffTool,
} from "../../src/objdiff/ObjdiffCommand.js";
import { projectAnalysisError } from "../../src/domain/analysisErrorProjection.js";
import {
  OwnedCommandFailure,
  type runOwnedCommand,
} from "../../src/process/OwnedCommand.js";
import type { ProviderProcessSupervisor } from "../../src/process/ProviderProcess.js";
import { spawnFailure } from "../support/process/spawnFailure.js";
import {
  ownedOutput,
  providerSnapshot,
} from "../support/reverseEngineeringCompositionFixtures.js";
import {
  TestReverseEngineeringService,
  type FakeCommand,
} from "../support/reverseEngineeringService.js";

const parse = (input: unknown) => objdiffInputSchema.parse(input);

it("builds one-shot argv for every operation without a shell", () => {
  expect(objdiffCommand(parse({ operation: "version" }))).toEqual([
    "--version",
  ]);
  expect(
    objdiffCommand(
      parse({
        operation: "diff",
        target_path: "/work/target.o",
        base_path: "/work/base.o",
        options: { "mips.instrCategory": "r5900", showSymbolSizes: true },
      }),
    ),
  ).toEqual([
    "diff",
    "-1",
    "/work/target.o",
    "-2",
    "/work/base.o",
    "-o",
    "-",
    "--format",
    "json",
    "-c",
    "showSymbolSizes=true",
    "-c",
    "mips.instrCategory=r5900",
  ]);
  expect(
    objdiffCommand(
      parse({ operation: "diff", target_path: "/work/with space/t o.o" }),
    ),
  ).toEqual([
    "diff",
    "-1",
    "/work/with space/t o.o",
    "-o",
    "-",
    "--format",
    "json",
  ]);
  expect(
    objdiffCommand(
      parse({
        operation: "project_diff",
        project_dir: "/work/project",
        unit: "main/game/player",
      }),
    ),
  ).toEqual([
    "diff",
    "-p",
    "/work/project",
    "-u",
    "main/game/player",
    "-o",
    "-",
    "--format",
    "json",
  ]);
  expect(
    objdiffCommand(
      parse({
        operation: "report",
        project_dir: "/work/project",
        deduplicate: true,
      }),
    ),
  ).toEqual([
    "report",
    "generate",
    "-p",
    "/work/project",
    "-o",
    "-",
    "-f",
    "json",
    "--deduplicate",
  ]);
  expect(
    objdiffCommand(
      parse({
        operation: "report_changes",
        previous_report_path: "/work/old.json",
        current_report_path: "/work/new.json",
      }),
    ),
  ).toEqual([
    "report",
    "changes",
    "/work/old.json",
    "/work/new.json",
    "-o",
    "-",
    "-f",
    "json",
  ]);
});

it("never passes the interactive or project-building modes", () => {
  for (const input of [
    parse({ operation: "diff", target_path: "/a.o" }),
    parse({ operation: "project_diff", project_dir: "/p", unit: "u" }),
    parse({ operation: "report", project_dir: "/p" }),
    parse({
      operation: "report_changes",
      previous_report_path: "/a.json",
      current_report_path: "/b.json",
    }),
  ]) {
    const argv = objdiffCommand(input);
    expect(argv).toContain("-o");
    expect(argv[argv.indexOf("-o") + 1]).toBe("-");
    expect(argv).not.toContain("--build");
    expect(argv).not.toContain("-x");
  }
});

it.each([
  ["an unlisted setting", { "build.command": "make" }],
  ["a value with a shell character", { demangler: "gnu;rm" }],
  ["a value with whitespace", { demangler: "gnu v3" }],
  ["a value that starts a flag", { demangler: "-o" }],
  ["a number", { demangler: 3 }],
  ["an empty value", { demangler: "" }],
])("refuses options with %s", (_name, options) => {
  expect(
    objdiffInputSchema.safeParse({
      operation: "diff",
      target_path: "/a.o",
      options,
    }).success,
  ).toBe(false);
});

it.each([
  ["a unit name that starts with a dash", "-u"],
  ["an empty unit name", ""],
  ["a unit name that starts with a control character", "\nab"],
  ["a unit name with NUL", "a\0b"],
])("refuses project_diff with %s", (_name, unit) => {
  expect(
    objdiffInputSchema.safeParse({
      operation: "project_diff",
      project_dir: "/p",
      unit,
    }).success,
  ).toBe(false);
});

it("accepts boolean and dotted-key options and rejects unknown operation fields", () => {
  expect(
    objdiffInputSchema.safeParse({
      operation: "report",
      project_dir: "/p",
      options: { "arm.vfpV2": true, "x86.formatter": "intel" },
    }).success,
  ).toBe(true);
  expect(
    objdiffInputSchema.safeParse({
      operation: "version",
      target_path: "/a.o",
    }).success,
  ).toBe(false);
  expect(
    objdiffInputSchema.safeParse({
      operation: "report_changes",
      previous_report_path: "/a.json",
      current_report_path: "/b.json",
      options: { demangler: "gnu" },
    }).success,
  ).toBe(false);
});

it("identifies only an objdiff-cli banner", () => {
  expect(identifyObjdiffTool("objdiff-cli 3.8.3")).toMatchObject({
    identity: { id: "objdiff.command", version: "3.8.3" },
  });
  expect(identifyObjdiffTool("objdiff-cli 3.9.0-rc.1")).toMatchObject({
    identity: { version: "3.9.0-rc.1" },
  });
  expect(identifyObjdiffTool("objdump 2.42")).toBeUndefined();
  expect(identifyObjdiffTool("objdiff-cli")).toBeUndefined();
  expect(identifyObjdiffTool("objdiff-cli 3.8.3 and more")).toBeUndefined();
});

it("records only an invalid configuration value as a refusal", () => {
  expect(
    objdiffCommandRejection(
      "Failed: Invalid value for mips.instrCategory: 'bogus'. Valid values: auto, r5900\n",
    ),
  ).toMatchObject({
    refusal: { reason: "invalid_option", command: null },
  });
  expect(
    objdiffCommandRejection("Failed: Failed to open /missing.o\n"),
  ).toBeUndefined();
  expect(objdiffCommandRejection("")).toBeUndefined();
});

it("states what each operation cannot attest", () => {
  const limits = (input: unknown) =>
    objdiffCommandLimitations(parse(input)).join("\n");
  expect(limits({ operation: "diff", target_path: "/a.o" })).toMatch(
    /No base object was selected/u,
  );
  expect(
    limits({ operation: "diff", target_path: "/a.o", base_path: "/b.o" }),
  ).not.toMatch(/No base object/u);
  expect(
    limits({ operation: "project_diff", project_dir: "/p", unit: "u" }),
  ).toMatch(/never runs the project's build command/u);
  expect(limits({ operation: "report", project_dir: "/p" })).toMatch(
    /not bound to Evidence/u,
  );
  expect(
    limits({
      operation: "report_changes",
      previous_report_path: "/a.json",
      current_report_path: "/b.json",
    }),
  ).toMatch(/Only the two report files are bound/u);
  expect(
    limits({
      operation: "diff",
      target_path: "/a.o",
      options: { demangler: "gnu" },
    }),
  ).toMatch(/does not check their values/u);
});

let toolDirectory = "";
let fakeExecutable = "";
beforeAll(async () => {
  toolDirectory = await mkdtemp(join(tmpdir(), "rea-objdiff-tool-"));
  fakeExecutable = join(toolDirectory, "objdiff-cli");
  await writeFile(fakeExecutable, "#!/bin/sh\n");
});
afterAll(async () => {
  await rm(toolDirectory, { recursive: true, force: true });
});

/** A service whose objdiff-cli lookup finds a file that the fake process stands in for. */
const objdiffService = (
  processes:
    | { readonly runOwned: typeof runOwnedCommand }
    | { readonly run: FakeCommand },
) =>
  new TestReverseEngineeringService({
    ...processes,
    lookup: async () => ({ status: "found", path: fakeExecutable }),
  });

const sha256 = (text: string) =>
  createHash("sha256").update(text).digest("hex");

const withObjects = async <T>(
  body: (paths: { target: string; base: string }) => Promise<T>,
): Promise<T> => {
  const directory = await mkdtemp(join(tmpdir(), "rea-objdiff-"));
  try {
    const target = join(directory, "target.o");
    const base = join(directory, "base.o");
    await writeFile(target, "target object");
    await writeFile(base, "base object");
    return await body({ target, base });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
};

/** A fake objdiff: the version banner for a probe, `stdout` for a command. */
const fakeObjdiff = (
  respond: (arguments_: readonly string[]) => ReturnType<typeof ownedOutput>,
) =>
  vi.fn<typeof runOwnedCommand>(async (spawn) =>
    spawn.arguments.length === 1 && spawn.arguments[0] === "--version"
      ? ownedOutput("objdiff-cli 3.8.3\n")
      : respond(spawn.arguments),
  );

it("binds both objects of a comparison by digest and records the banner version", async () => {
  await withObjects(async ({ target, base }) => {
    const run = fakeObjdiff(() => ownedOutput('{"left":{},"right":{}}\n'));
    const service = objdiffService({ runOwned: run });
    try {
      const result = await service.diffObjectsWithObjdiff({
        operation: "diff",
        target_path: target,
        base_path: base,
      });
      if (!result.ok) throw result.error;
      const evidence = result.value;
      expect(evidence.provider).toMatchObject({
        id: "objdiff.command",
        version: "3.8.3",
      });
      expect(evidence.parameters).toMatchObject({
        operation: "diff",
        target_path: target,
        base_path: base,
        secondary_artifacts: [
          {
            role: "base",
            path: base,
            sha256: sha256("base object"),
            sha256_after: sha256("base object"),
            changed: false,
          },
        ],
      });
      expect(evidence.subject).toMatchObject({
        identity: { sha256: sha256("target object") },
      });
      expect(evidence.normalized_result).toMatchObject({
        stdout: '{"left":{},"right":{}}\n',
        artifact_changed: false,
        completion_status: "complete",
      });
      const command = run.mock.calls.find(
        ([spawn]) => spawn.arguments[0] === "diff",
      );
      expect(command?.[0].arguments).toEqual([
        "diff",
        "-1",
        target,
        "-2",
        base,
        "-o",
        "-",
        "--format",
        "json",
      ]);
      expect(command?.[0].env).toMatchObject({
        NO_COLOR: "1",
        RUST_BACKTRACE: "0",
      });
    } finally {
      await service.close();
    }
  });
});

it("reports a base object that changed while objdiff ran", async () => {
  await withObjects(async ({ target, base }) => {
    const run = fakeObjdiff(() => {
      // The command rewrites the base object before it exits.
      writeFileSync(base, "rewritten base object");
      return ownedOutput("{}\n");
    });
    const service = objdiffService({ runOwned: run });
    try {
      const result = await service.diffObjectsWithObjdiff({
        operation: "diff",
        target_path: target,
        base_path: base,
      });
      if (!result.ok) throw result.error;
      expect(result.value.parameters).toMatchObject({
        secondary_artifacts: [
          {
            role: "base",
            sha256: sha256("base object"),
            sha256_after: sha256("rewritten base object"),
            changed: true,
          },
        ],
      });
      expect(result.value.limitations.join("\n")).toMatch(/base.*changed/isu);
    } finally {
      await service.close();
    }
  });
});

it("names the request field of a base object that cannot be read", async () => {
  await withObjects(async ({ target }) => {
    const run = fakeObjdiff(() => ownedOutput("{}\n"));
    const service = objdiffService({ runOwned: run });
    try {
      const result = await service.diffObjectsWithObjdiff({
        operation: "diff",
        target_path: target,
        base_path: join(tmpdir(), "rea-objdiff-missing", "base.o"),
      });
      expect(result.ok).toBe(false);
      if (result.ok) throw new Error("Expected a read failure");
      expect(JSON.stringify(projectAnalysisError(result.error))).toContain(
        "base_path",
      );
      expect(
        run.mock.calls.some(([spawn]) => spawn.arguments[0] === "diff"),
      ).toBe(false);
    } finally {
      await service.close();
    }
  });
});

it("records an invalid configuration value as a refusal with empty output", async () => {
  await withObjects(async ({ target, base }) => {
    const service = objdiffService({
      run: async (_command, arguments_) => {
        if (arguments_[0] === "--version")
          return { stdout: "objdiff-cli 3.8.3\n", stderr: "" };
        throw Object.assign(new Error("exit 1"), {
          code: 1,
          stdout: "",
          stderr:
            "Failed: Invalid value for mips.instrCategory: 'bogus'. Valid values: auto, r5900\n",
        });
      },
    });
    try {
      const result = await service.diffObjectsWithObjdiff({
        operation: "diff",
        target_path: target,
        base_path: base,
        options: { "mips.instrCategory": "bogus" },
      });
      if (!result.ok) throw result.error;
      expect(result.value.normalized_result).toMatchObject({
        completion_status: "rejected",
        exit_code: 1,
        stdout: "",
        refusal: { reason: "invalid_option" },
      });
      expect(result.value.limitations.join("\n")).toMatch(
        /refused a configuration value/u,
      );
    } finally {
      await service.close();
    }
  });
});

it("runs no comparison for the version operation and binds no file", async () => {
  const run = fakeObjdiff(() => ownedOutput("objdiff-cli 3.8.3\n"));
  const service = objdiffService({ runOwned: run });
  try {
    const result = await service.diffObjectsWithObjdiff({
      operation: "version",
    });
    if (!result.ok) throw result.error;
    expect(result.value.normalized_result).toMatchObject({
      stdout: "objdiff-cli 3.8.3\n",
    });
    expect(result.value.parameters).not.toHaveProperty("secondary_artifacts");
    expect(result.value.subject.identity.kind).toBe("unknown");
  } finally {
    await service.close();
  }
});

it("binds a project's objdiff.json and refuses a missing one by field", async () => {
  const directory = await mkdtemp(join(tmpdir(), "rea-objdiff-project-"));
  const run = fakeObjdiff(() => ownedOutput("{}\n"));
  const service = objdiffService({ runOwned: run });
  try {
    const missing = await service.diffObjectsWithObjdiff({
      operation: "report",
      project_dir: directory,
    });
    expect(missing.ok).toBe(false);
    if (missing.ok) throw new Error("Expected a missing objdiff.json");
    expect(JSON.stringify(projectAnalysisError(missing.error))).toContain(
      "project_dir",
    );
    await writeFile(join(directory, "objdiff.json"), "{}");
    const found = await service.diffObjectsWithObjdiff({
      operation: "report",
      project_dir: directory,
    });
    if (!found.ok) throw found.error;
    expect(found.value.subject).toMatchObject({
      identity: { sha256: sha256("{}") },
    });
    expect(found.value.parameters).not.toHaveProperty("secondary_artifacts");
  } finally {
    await service.close();
    await rm(directory, { recursive: true, force: true });
  }
});

it("binds both reports of report_changes", async () => {
  const directory = await mkdtemp(join(tmpdir(), "rea-objdiff-reports-"));
  const previous = join(directory, "old.json");
  const current = join(directory, "new.json");
  await writeFile(previous, "old report");
  await writeFile(current, "new report");
  const run = fakeObjdiff(() => ownedOutput("{}\n"));
  const service = objdiffService({ runOwned: run });
  try {
    const result = await service.diffObjectsWithObjdiff({
      operation: "report_changes",
      previous_report_path: previous,
      current_report_path: current,
    });
    if (!result.ok) throw result.error;
    expect(result.value.subject).toMatchObject({
      identity: { sha256: sha256("new report") },
    });
    expect(result.value.parameters).toMatchObject({
      secondary_artifacts: [
        {
          role: "previous_report",
          path: previous,
          sha256: sha256("old report"),
        },
      ],
    });
  } finally {
    await service.close();
    await rm(directory, { recursive: true, force: true });
  }
});

it.each(["ENOENT", "EACCES"] as const)(
  "reports a %s launch failure under REA_OBJDIFF_COMMAND for every operation",
  async (code) => {
    const command = join(tmpdir(), "rea-objdiff-missing", "objdiff-cli");
    const service = new TestReverseEngineeringService({
      environment: { REA_OBJDIFF_COMMAND: command },
      runOwned: async () => {
        throw spawnFailure(code, command);
      },
    });
    try {
      const result = await service.diffObjectsWithObjdiff({
        operation: "version",
      });
      if (result.ok) throw new Error("Expected a launch failure");
      expect(projectAnalysisError(result.error)).toMatchObject({
        code: "capability_unavailable",
        retryable: false,
        details: {
          provider_id: "objdiff.command",
          diagnostics: {
            boundary: "provider-launch",
            command,
            system_code: code,
          },
        },
        remediation: { action: expect.stringContaining("REA_OBJDIFF_COMMAND") },
      });
    } finally {
      await service.close();
    }
  },
);

it("preserves the caller reason when cancellation arrives after objdiff output", async () => {
  await withObjects(async ({ target, base }) => {
    const reason = Object.freeze({ requested: "stop-after-output" });
    const controller = new AbortController();
    const service = new TestReverseEngineeringService({
      runOwned: async () => {
        controller.abort(reason);
        return ownedOutput("{}\n");
      },
    });
    try {
      const result = await service.diffObjectsWithObjdiff(
        { operation: "diff", target_path: target, base_path: base },
        { signal: controller.signal },
      );
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.error._tag).toBe("AnalysisCancelledError");
      expect(result.error.cause).toBe(reason);
      expect(result.error.partialObservation).toMatchObject({
        normalized_result: { stdout: "{}\n" },
        raw_result: null,
      });
    } finally {
      await service.close();
    }
  });
});

it("retains an objdiff command's unverified process owner until a later comparison stops it", async () => {
  await withObjects(async ({ target, base }) => {
    let stopped = false;
    const cleanupOwner = {
      stop: vi.fn(async () =>
        stopped
          ? { status: "verified-cleanup" as const }
          : { status: "incomplete" as const, reason: "objdiff group remains" },
      ),
    } as unknown as ProviderProcessSupervisor;
    const runOwned = vi
      .fn<typeof runOwnedCommand>()
      .mockRejectedValueOnce(
        new OwnedCommandFailure(
          "process",
          "objdiff cleanup could not be verified",
          providerSnapshot({ exitCode: null }),
          "objdiff group remains",
          undefined,
          ["run-id", "pid:42"],
          cleanupOwner,
        ),
      )
      .mockResolvedValue(providerSnapshot());
    const service = new TestReverseEngineeringService({ runOwned });
    const request = {
      operation: "diff",
      target_path: target,
      base_path: base,
    } as const;
    try {
      const first = await service.diffObjectsWithObjdiff(request);
      if (first.ok) throw new Error("Expected retained objdiff cleanup");
      expect(first.error.cleanupIncomplete).toBe(true);
      expect(first.error.cleanup).toMatchObject({
        reason: "objdiff group remains",
        resources: ["run-id", "pid:42"],
      });

      const blocked = await service.diffObjectsWithObjdiff(request);
      expect(blocked).toMatchObject({
        ok: false,
        error: { cleanupIncomplete: true },
      });
      expect(runOwned).toHaveBeenCalledOnce();

      stopped = true;
      const recovered = await service.diffObjectsWithObjdiff(request);
      if (!recovered.ok) throw recovered.error;
      expect(first.error.cleanupIncomplete).toBe(false);
      expect(cleanupOwner.stop).toHaveBeenCalledTimes(2);
      expect(runOwned).toHaveBeenCalledTimes(2);
    } finally {
      await service.close().catch(() => undefined);
    }
  });
});
