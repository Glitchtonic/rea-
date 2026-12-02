import type { ObjdiffSelection } from "../../domain/objdiff.js";
import { appendCallerPath } from "../../filesystem/callerPath.js";

/** A file beside the target that the command reads, named by its role in the command. */
export interface SecondaryArtifactRequest {
  readonly role: string;
  /** The request field that selected the file. */
  readonly field: string;
  readonly path: string;
}

/** The local files an objdiff operation reads and Evidence binds by digest. */
export interface ObjdiffArtifacts {
  /** The artifact Evidence names as its target; absent when objdiff reads no file. */
  readonly primary:
    | { readonly field: string; readonly path: string }
    | undefined;
  readonly secondary: readonly SecondaryArtifactRequest[];
}

/** The project configuration objdiff reads first; `objdiff.yml` and `objdiff.yaml` are not read. */
export const OBJDIFF_PROJECT_CONFIG = "objdiff.json";

/**
 * Which files Evidence binds for one objdiff operation. A comparison binds
 * both objects; a project operation binds the project's objdiff.json, because
 * the objects it names are chosen by objdiff itself; a report comparison binds
 * both reports.
 */
export const objdiffArtifacts = (input: ObjdiffSelection): ObjdiffArtifacts => {
  switch (input.operation) {
    case "version":
      return { primary: undefined, secondary: [] };
    case "diff":
      return {
        primary: { field: "target_path", path: input.target_path },
        secondary:
          input.base_path === undefined
            ? []
            : [{ role: "base", field: "base_path", path: input.base_path }],
      };
    case "project_diff":
    case "report":
      return {
        primary: {
          field: "project_dir",
          path: appendCallerPath(input.project_dir, OBJDIFF_PROJECT_CONFIG),
        },
        secondary: [],
      };
    case "report_changes":
      return {
        primary: {
          field: "current_report_path",
          path: input.current_report_path,
        },
        secondary: [
          {
            role: "previous_report",
            field: "previous_report_path",
            path: input.previous_report_path,
          },
        ],
      };
  }
};
