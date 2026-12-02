import type { CommandRejection } from "../domain/commandObservation.js";
import type { ObjdiffOptions, ObjdiffSelection } from "../domain/objdiff.js";
import type {
  ProviderToolIdentification,
  ProviderVersionProbe,
} from "../domain/reverseEngineering.js";
import { absoluteCallerPath } from "../filesystem/callerPath.js";
import { OBJDIFF_PROVIDER_IDENTITY } from "./ObjdiffProviderIdentity.js";

/** `-c key=value` for each setting the caller selected, in the schema's order. */
const objdiffOptionArguments = (
  options: ObjdiffOptions | undefined,
): readonly string[] =>
  Object.entries(options ?? {}).flatMap(([key, value]) => [
    "-c",
    `${key}=${String(value)}`,
  ]);

/**
 * Build objdiff-cli argv without invoking a shell. Every comparison passes
 * `-o -`, objdiff's one-shot mode: it writes its result to stdout and never
 * opens the interactive viewer or runs a project's build command.
 */
export const objdiffCommand = (input: ObjdiffSelection): readonly string[] => {
  switch (input.operation) {
    case "version":
      return ["--version"];
    case "diff":
      return [
        "diff",
        "-1",
        absoluteCallerPath(input.target_path),
        ...(input.base_path === undefined
          ? []
          : ["-2", absoluteCallerPath(input.base_path)]),
        "-o",
        "-",
        "--format",
        "json",
        ...objdiffOptionArguments(input.options),
      ];
    case "project_diff":
      return [
        "diff",
        "-p",
        absoluteCallerPath(input.project_dir),
        "-u",
        input.unit,
        "-o",
        "-",
        "--format",
        "json",
        ...objdiffOptionArguments(input.options),
      ];
    case "report":
      return [
        "report",
        "generate",
        "-p",
        absoluteCallerPath(input.project_dir),
        "-o",
        "-",
        "-f",
        "json",
        ...(input.deduplicate ? ["--deduplicate"] : []),
        ...objdiffOptionArguments(input.options),
      ];
    case "report_changes":
      return [
        "report",
        "changes",
        absoluteCallerPath(input.previous_report_path),
        absoluteCallerPath(input.current_report_path),
        "-o",
        "-",
        "-f",
        "json",
      ];
  }
};

/** What REA cannot attest about the objdiff command it built for `input`. */
export const objdiffCommandLimitations = (
  input: ObjdiffSelection,
): readonly string[] => {
  const options =
    "options" in input && input.options !== undefined
      ? [
          "The caller-selected objdiff settings changed how objdiff disassembles and compares. REA does not check their values; objdiff's JSON is the only record of how they applied.",
        ]
      : [];
  switch (input.operation) {
    case "version":
      return [
        "The captured output is the selected command's response and does not establish support for any object format or architecture.",
      ];
    case "diff":
      return [
        "Match percentages and instruction rows are objdiff's own comparison of the two objects; REA does not recompute them. A symbol matches only when objdiff pairs it by name.",
        ...(input.base_path === undefined
          ? [
              "No base object was selected, so objdiff listed the target alone: no symbol is paired and none has a match percentage.",
            ]
          : []),
        ...options,
      ];
    case "project_diff":
      return [
        "Evidence binds the project's objdiff.json. The target and base objects it names were read by objdiff and are not bound to Evidence, so a changed or stale object is not detected.",
        "REA never runs the project's build command: objdiff compared the objects as they stood on disk.",
        ...options,
      ];
    case "report":
      return [
        "Evidence binds the project's objdiff.json. Every target and base object it names was read by objdiff and is not bound to Evidence, so a changed or stale object is not detected.",
        "REA never runs the project's build command: the report covers the objects as they stood on disk.",
        ...options,
      ];
    case "report_changes":
      return [
        "Only the two report files are bound to Evidence. objdiff compares what they record and does not read the project or its objects.",
      ];
  }
};

/**
 * The refusal line objdiff-cli prints, when its failure names a setting or
 * value. objdiff exits 1 with `Failed: <reason>` for every error, so only a
 * line that names an invalid configuration value is a refusal of the command;
 * the other failures stay observed exit codes with their stderr.
 */
export const objdiffCommandRejection = (
  stderr: string,
): CommandRejection | undefined => {
  for (const text of stderr.split(/\r?\n/u)) {
    const match = /^Failed: (Invalid value for .+)$/u.exec(text);
    if (match === null) continue;
    return {
      refusal: { reason: "invalid_option", command: null, line: text },
      limitation: `objdiff refused a configuration value (${match[1] ?? text}; recorded in refusal). It ran no comparison, so stdout is empty and says nothing about the objects. Correct the value in options, which the refusal line lists, and run it again.`,
    };
  }
  return undefined;
};

/**
 * The first line objdiff-cli prints for --version: `objdiff-cli 3.8.3`.
 * A line that names another tool or has no version identifies nothing.
 */
const VERSION_BANNER = /^objdiff-cli (?<version>\d[\w.+-]*)$/u;

export const identifyObjdiffTool = (
  banner: string,
): ProviderToolIdentification | undefined => {
  const version = VERSION_BANNER.exec(banner)?.groups?.version;
  return version === undefined
    ? undefined
    : {
        identity: { ...OBJDIFF_PROVIDER_IDENTITY, version },
        limitations: [],
      };
};

/** Identify the selected tool; the service probes before every command. */
export const OBJDIFF_VERSION_PROBE: ProviderVersionProbe = {
  arguments: ["--version"],
  identify: identifyObjdiffTool,
  assumedIdentity:
    "No --version banner identified the tool that REA_OBJDIFF_COMMAND selected; the provider name objdiff is assumed from that setting, not observed.",
};
