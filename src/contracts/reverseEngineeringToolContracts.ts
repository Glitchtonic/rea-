import { commandObservationSchema } from "../domain/commandObservation.js";
import { objdumpSummaryViewResultSchema } from "../domain/analysisView/summarySchemas/objdumpSummarySchema.js";
import { objdiffSummaryViewResultSchema } from "../domain/analysisView/summarySchemas/objdiffSummarySchema.js";
import { objdiffInputSchema } from "../domain/objdiff.js";

import {
  objdumpInputSchema,
  rizinInputSchema,
} from "../domain/reverseEngineering.js";
import type { ToolContract } from "./toolContractTypes.js";
import { evidenceResultOf } from "./toolOutputSchemaPrimitives.js";
import { analysisDetailOutputSchemaOf } from "./analysisDetail.js";
import { toolContractMetadata, toolEffects } from "./toolEffects.js";

/** Caller-selected GNU objdump and Rizin observations. */
export const REVERSE_ENGINEERING_TOOL_CONTRACTS = [
  {
    name: "inspect_with_objdump",
    cli: true,
    ...toolContractMetadata(
      "inspect_with_objdump",
      toolEffects({
        mutatesSession: true,
        launchesProcess: true,
      }),
    ),
    kind: "native-provider",
    description:
      "Inspect a local artifact with caller-selected objdump and GNU-style arguments; the executable implementation/version is unverified. operation disassemble optionally scopes to symbol; omission selects all code sections. operation architectures needs no path and captures -i output without establishing artifact support. Returns authoritative stdout/stderr and artifact SHA-256, with lossy UTF-8 and truncation explicit; there is no stable normalized disassembly format. DWARF debug links are off unless follow_debug_links true; external file identities remain unbound. DEBUGINFOD_URLS is cleared to prevent debuginfod requests. Omitted detail returns Evidence within the agent result budget, else the retained summary; summary retains it and returns one command observation for later inspect_analysis_view/export via parent_evidence_id. command_timeout_ms bounds each phase; max_output_bytes independently bounds combined output (16 MiB default). Both apply next call without restart; truncation termination leaves completion unknown, and raising output does not raise client receive limits.",
    inputSchema: objdumpInputSchema,
    outputSchema: analysisDetailOutputSchemaOf(
      commandObservationSchema,
      objdumpSummaryViewResultSchema,
    ),
    examples: [
      {
        title: "Disassemble code sections",
        input: { path: "/tmp/program", operation: "disassemble" },
      },
      {
        title: "List advertised BFD targets",
        input: { operation: "architectures" },
      },
    ],
  },
  {
    name: "diff_objects_with_objdiff",
    cli: true,
    ...toolContractMetadata(
      "diff_objects_with_objdiff",
      toolEffects({
        mutatesSession: true,
        launchesProcess: true,
      }),
    ),
    kind: "native-provider",
    description:
      "Compare relocatable object files (ELF .o, COFF .obj; never a linked executable) with caller-selected objdiff-cli for matching decompilation: what the original code for one source file compiles to against what current source compiles to. operation diff compares target_path (expected) with base_path and returns objdiff's JSON for every symbol, with per-symbol match percent and aligned instruction rows; without base_path the target is listed alone. project_diff does the same for one unit of an objdiff.json project; report returns the project's progress report; report_changes compares two saved reports; version prints the banner. REA never runs a project's build: objects must already exist, and a project's objects are read by objdiff and not bound to Evidence. options passes allowlisted objdiff settings, such as mips.instrCategory r5900 for PS2. objdiff's stdout is authoritative and Evidence binds the target and base (or objdiff.json, or both reports) by SHA-256 before and after. Omitted detail returns Evidence within the agent result budget, else the retained summary; summary parses the output into the worst-first symbol or unit table and retains it, so inspect_analysis_view can page symbols, units or one symbol's instruction rows (view kind objdiff) via parent_evidence_id. command_timeout_ms bounds each phase; max_output_bytes independently bounds combined output (16 MiB default); both apply next call without restart.",
    inputSchema: objdiffInputSchema,
    outputSchema: analysisDetailOutputSchemaOf(
      commandObservationSchema,
      objdiffSummaryViewResultSchema,
    ),
    examples: [
      {
        title: "Diff what the source compiles to against the original",
        input: {
          operation: "diff",
          target_path: "/work/build/target/player.o",
          base_path: "/work/build/base/player.o",
          options: { "mips.instrCategory": "r5900" },
        },
      },
      {
        title: "Report a project's progress",
        input: { operation: "report", project_dir: "/work/decomp" },
      },
    ],
  },
  {
    name: "execute_rizin_command",
    cli: true,
    ...toolContractMetadata(
      "execute_rizin_command",
      toolEffects({
        mutatesTarget: true,
        mutatesSession: true,
        writesFilesystem: true,
        launchesProcess: true,
        accessesNetwork: true,
        mayDiscardData: true,
        executesForeignCode: true,
        idempotent: false,
      }),
    ),
    kind: "native-provider",
    description:
      "Run one caller-selected Rizin command on a local artifact. Commands/plugins can execute code, mutate files, access network and read outside the artifact; those external inputs are not Evidence-bound. Suppresses user settings/scripts but retains plugins. Raw stdout/stderr is authoritative, JSON is command-specific, and UTF-8 loss/truncation is explicit; output-limit termination leaves completion unknown. Rizin exits 0 even when its shell refuses a statement; completion_status rejected marks that refusal, and later statements did not run. Other command failures can still exit 0, so inspect stderr before treating empty output as absence. Before each command REA also runs the selected executable with -v; provider.name/version come from its banner and can name another tool REA_RIZIN_COMMAND selected, such as radare2, or are assumed without an identifying banner (provider_identity). For raw images, asm_arch/asm_bits/asm_cpu select decoding and base_address maps offset 0; base_address also passes -n to skip loaders even on ELF, without REA confirming either. An admitted command retires shared binary analysis: call close_binary first if Ghidra or a resource-only session is active, then open_binary after effects settle. command_timeout_ms is per-phase and max_output_bytes bounds combined output (16 MiB default); both apply next call without restart and do not raise client receive limits or persistent debugger deadlines.",
    inputSchema: rizinInputSchema,
    outputSchema: evidenceResultOf(commandObservationSchema),
    examples: [
      {
        title: "Inspect binary information",
        input: { path: "/tmp/program", command: "iI" },
      },
    ],
  },
] as const satisfies readonly ToolContract[];
