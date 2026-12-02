import { z } from "zod";
import { commandEvidenceDetailSchema } from "./commandObservation.js";
import { absoluteLocalPathStringSchema } from "./localPath.js";
import { commandExecutionFields } from "./reverseEngineering.js";
import { rejectUnpairedSurrogates } from "./stringPatterns.js";

/** Every operation of diff_objects_with_objdiff. */
export const OBJDIFF_OPERATIONS = [
  "diff",
  "project_diff",
  "report",
  "report_changes",
  "version",
] as const;

/**
 * objdiff settings that REA passes with `-c key=value`. Each is a display or
 * diff setting from objdiff's own configuration schema
 * (objdiff-core/config-schema.json); none selects a file, a command or an
 * output. objdiff validates each value and refuses one it does not know, so
 * REA checks only the key and the spelling.
 */
export const OBJDIFF_OPTION_KEYS = [
  "preferredStringEncoding",
  "functionRelocDiffs",
  "demangler",
  "showSymbolSizes",
  "spaceBetweenArgs",
  "combineDataSections",
  "combineTextSections",
  "analyzeDataFlow",
  "showDataFlow",
  "arm.archVersion",
  "arm.vfpV2",
  "arm.unifiedSyntax",
  "arm.avRegisters",
  "arm.r9Usage",
  "arm.slUsage",
  "arm.fpUsage",
  "arm.ipUsage",
  "mips.abi",
  "mips.instrCategory",
  "mips.registerPrefix",
  "mips.prodgSnAsInvertedRegs",
  "ppc.calculatePoolRelocations",
  "x86.formatter",
] as const;

const optionValueSchema = z.union([
  z.boolean(),
  z
    .string()
    .regex(
      /^[A-Za-z0-9_]{1,64}$/u,
      "must be an objdiff setting value: letters, digits or '_'",
    ),
]);

const optionShape = Object.fromEntries(
  OBJDIFF_OPTION_KEYS.map((key) => [key, optionValueSchema.exactOptional()]),
) as {
  [Key in (typeof OBJDIFF_OPTION_KEYS)[number]]: ReturnType<
    typeof optionValueSchema.exactOptional
  >;
};

const objdiffOptionsSchema = z
  .strictObject(optionShape)
  .exactOptional()
  .describe(
    'objdiff settings, passed as -c key=value, such as {"mips.instrCategory":"r5900"} for PS2 objects. A boolean passes as true or false. objdiff refuses a value it does not know and names the accepted ones; REA does not check values. Applies to every object in the call.',
  );

const objectPathSchema = (what: string) =>
  absoluteLocalPathStringSchema.describe(
    `${what} Local relocatable object file (ELF .o or COFF .obj), never a linked executable.`,
  );

const projectDirSchema = absoluteLocalPathStringSchema.describe(
  "Local project directory whose objdiff.json (objdiff.yml and objdiff.yaml are not read) lists the units. Relative object paths listed in objdiff.json resolve against it. REA never runs the project's build: the objects must already exist.",
);

const diffInputSchema = z.strictObject({
  operation: z.literal("diff"),
  target_path: objectPathSchema(
    "Target object: the expected result, such as code split from the original program.",
  ),
  base_path: objectPathSchema(
    "Base object: what the current source compiles to. Omitted, objdiff lists the target alone and no symbol has a match percent.",
  ).exactOptional(),
  options: objdiffOptionsSchema,
  ...commandExecutionFields,
});

const projectDiffInputSchema = z.strictObject({
  operation: z.literal("project_diff"),
  project_dir: projectDirSchema,
  unit: rejectUnpairedSurrogates(
    z
      .string()
      .min(1)
      .regex(
        /^[^\x00-\x1F\x2D][^\x00]*$/u,
        "A unit name cannot start with '-' or a control character, or contain NUL.",
      ),
    "Unit name must be well-formed Unicode.",
  ).describe(
    "Exact unit name from the project's objdiff.json, such as main/game/player.",
  ),
  options: objdiffOptionsSchema,
  ...commandExecutionFields,
});

const reportInputSchema = z.strictObject({
  operation: z.literal("report"),
  project_dir: projectDirSchema,
  deduplicate: z
    .boolean()
    .default(false)
    .describe(
      "Count a global or weak symbol once across units. objdiff then runs single-threaded.",
    ),
  options: objdiffOptionsSchema,
  ...commandExecutionFields,
});

const reportChangesInputSchema = z.strictObject({
  operation: z.literal("report_changes"),
  previous_report_path: absoluteLocalPathStringSchema.describe(
    "Local JSON report saved earlier from the report operation.",
  ),
  current_report_path: absoluteLocalPathStringSchema.describe(
    "Local JSON report saved later from the report operation.",
  ),
  ...commandExecutionFields,
});

const versionInputSchema = z.strictObject({
  operation: z.literal("version"),
  ...commandExecutionFields,
});

/** Caller-selected objdiff operation and independent Evidence delivery. */
export const objdiffInputSchema = z.discriminatedUnion("operation", [
  diffInputSchema.extend({ detail: commandEvidenceDetailSchema }),
  projectDiffInputSchema.extend({ detail: commandEvidenceDetailSchema }),
  reportInputSchema.extend({ detail: commandEvidenceDetailSchema }),
  reportChangesInputSchema.extend({ detail: commandEvidenceDetailSchema }),
  versionInputSchema.extend({ detail: commandEvidenceDetailSchema }),
]);

/** One validated objdiff operation without Evidence delivery or execution controls. */
export type ObjdiffSelection =
  | z.output<typeof diffInputSchema>
  | z.output<typeof projectDiffInputSchema>
  | z.output<typeof reportInputSchema>
  | z.output<typeof reportChangesInputSchema>
  | z.output<typeof versionInputSchema>;

export type ObjdiffOptions = NonNullable<
  z.output<typeof diffInputSchema>["options"]
>;
