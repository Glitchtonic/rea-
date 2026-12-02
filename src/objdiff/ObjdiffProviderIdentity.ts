/** Source-owned static provider identity and public operation names. */
export const OBJDIFF_PROVIDER_IDENTITY = {
  id: "objdiff.command",
  name: "objdiff command",
  version: null,
} as const;

/** How a caller repairs the configured objdiff command. */
export const OBJDIFF_COMMAND_REPAIR = {
  provider: "objdiff",
  setting: "REA_OBJDIFF_COMMAND",
  remediationAction:
    "Set REA_OBJDIFF_COMMAND to an installed executable objdiff-cli command, or make objdiff-cli available on PATH. Check execute permission on the command and search permission on its parent directories before retrying.",
} as const;
