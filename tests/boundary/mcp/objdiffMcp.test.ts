import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import pino from "pino";
import { afterAll, beforeAll, expect, it, onTestFinished, vi } from "vitest";
import { EvidenceMcpServer } from "../../../src/server/EvidenceMcpServer.js";
import { registerServiceTools } from "../../../src/server/serviceToolBindings.js";
import { createToolResultDelivery } from "../../../src/server/toolResult.js";
import { parseEvidence, type Evidence } from "../../../src/domain/evidence.js";
import { ok } from "../../../src/domain/result.js";
import type { runOwnedCommand } from "../../../src/process/OwnedCommand.js";
import { TestReverseEngineeringService } from "../../support/reverseEngineeringService.js";
import { ownedOutput } from "../../support/reverseEngineeringCompositionFixtures.js";
import { advertisedMcpToolSchemas } from "../../fixtures/advertisedMcpTool.js";
import { createMcpSchemaValidation } from "../../fixtures/mcpSchemaValidation.js";
import { parseMcpToolError } from "../../fixtures/mcpToolError.js";

const comparison = JSON.stringify({
  left: {
    symbols: [
      {
        name: "same",
        kind: "SYMBOL_FUNCTION",
        size: "8",
        target_symbol: 0,
        match_percent: 100,
      },
      {
        name: "differs",
        kind: "SYMBOL_FUNCTION",
        size: "12",
        target_symbol: 1,
        match_percent: 40,
        instructions: [
          {
            diff_kind: "DIFF_REPLACE",
            instruction: { address: "0", formatted: "addiu v0, a0, 1" },
          },
        ],
      },
    ],
  },
  right: {
    symbols: [
      {
        name: "same",
        kind: "SYMBOL_FUNCTION",
        size: "8",
        target_symbol: 0,
        match_percent: 100,
      },
      {
        name: "differs",
        kind: "SYMBOL_FUNCTION",
        size: "12",
        target_symbol: 1,
        match_percent: 40,
        instructions: [
          {
            diff_kind: "DIFF_REPLACE",
            instruction: { address: "0", formatted: "addiu v0, a0, 2" },
          },
        ],
      },
    ],
  },
});

let directory = "";
let target = "";
let base = "";
let executable = "";
beforeAll(async () => {
  directory = await mkdtemp(join(tmpdir(), "rea-objdiff-mcp-"));
  target = join(directory, "target.o");
  base = join(directory, "base.o");
  executable = join(directory, "objdiff-cli");
  await writeFile(target, "target object");
  await writeFile(base, "base object");
  await writeFile(executable, "#!/bin/sh\n");
});
afterAll(async () => {
  await rm(directory, { recursive: true, force: true });
});

const connect = async (retain = true) => {
  const ledger = new Map<string, Evidence>();
  const record = (evidence: Evidence) => {
    ledger.set(evidence.evidence_id, evidence);
    return ok("added" as const);
  };
  const server = new EvidenceMcpServer(
    { name: "objdiff-mcp", version: "1" },
    {},
    retain ? record : undefined,
    createToolResultDelivery(2 * 1024 * 1024),
  );
  const run = vi.fn<typeof runOwnedCommand>(async (spawn) =>
    spawn.arguments[0] === "--version"
      ? ownedOutput("objdiff-cli 3.8.3\n")
      : ownedOutput(comparison),
  );
  const service = new TestReverseEngineeringService({
    runOwned: run,
    lookup: async () => ({ status: "found", path: executable }),
  });
  registerServiceTools(
    server,
    {
      analysisView: {},
      reverseEngineering: { service, session: undefined },
    },
    {
      logger: pino({ enabled: false }),
      evidenceById: retain ? (id: string) => ledger.get(id) : undefined,
      recordEvidence: retain ? record : undefined,
    },
  );
  const client = new Client(
    { name: "objdiff-client", version: "1" },
    { jsonSchemaValidator: createMcpSchemaValidation() },
  );
  onTestFinished(async () => {
    await client.close();
    await server.close();
    await service.close();
  });
  const [clientTransport, serverTransport] =
    InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  return { client, ledger, run };
};

it("accepts every operation under the advertised input schema", async () => {
  const { client } = await connect();
  const schemas = await advertisedMcpToolSchemas(
    client,
    "diff_objects_with_objdiff",
  );
  for (const input of [
    { operation: "version" },
    { operation: "diff", target_path: target, base_path: base },
    {
      operation: "diff",
      target_path: target,
      options: { "mips.instrCategory": "r5900", showSymbolSizes: true },
      detail: "summary",
    },
    { operation: "project_diff", project_dir: directory, unit: "main/a" },
    { operation: "report", project_dir: directory, deduplicate: true },
    {
      operation: "report_changes",
      previous_report_path: target,
      current_report_path: base,
    },
  ])
    expect(
      schemas.ajv.validate(schemas.inputSchema, input),
      JSON.stringify(input),
    ).toBe(true);
});

it("delivers complete Evidence that binds both objects and retains it", async () => {
  const { client, ledger, run } = await connect();
  const schemas = await advertisedMcpToolSchemas(
    client,
    "diff_objects_with_objdiff",
  );
  const reply = await client.callTool(
    {
      name: "diff_objects_with_objdiff",
      arguments: { operation: "diff", target_path: target, base_path: base },
    },
    { toolDefinition: schemas.toolDefinition },
  );
  expect(reply.isError).not.toBe(true);
  const evidence = parseEvidence(reply.structuredContent);
  expect(evidence.provider).toMatchObject({
    id: "objdiff.command",
    version: "3.8.3",
  });
  expect(evidence.normalized_result).toMatchObject({
    stdout: comparison,
    completion_status: "complete",
  });
  expect(evidence.parameters).toMatchObject({
    operation: "diff",
    secondary_artifacts: [{ role: "base", path: base, changed: false }],
  });
  expect(ledger.get(evidence.evidence_id)).toEqual(evidence);
  expect(
    run.mock.calls.some(([spawn]) => spawn.arguments.includes("diff")),
  ).toBe(true);
});

it("summarizes by symbol and pages the retained comparison through inspect_analysis_view", async () => {
  const { client, ledger } = await connect();
  const schemas = await advertisedMcpToolSchemas(
    client,
    "diff_objects_with_objdiff",
  );
  const viewSchemas = await advertisedMcpToolSchemas(
    client,
    "inspect_analysis_view",
  );
  const reply = await client.callTool(
    {
      name: "diff_objects_with_objdiff",
      arguments: {
        operation: "diff",
        target_path: target,
        base_path: base,
        detail: "summary",
      },
    },
    { toolDefinition: schemas.toolDefinition },
  );
  expect(reply.isError).not.toBe(true);
  const summary = parseEvidence(reply.structuredContent);
  expect(summary.raw_result).toBeNull();
  const result = summary.normalized_result as {
    parent_evidence_id: string;
    summary: { objdiff: Record<string, unknown> } & Record<string, unknown>;
  };
  expect(result.summary).not.toHaveProperty("stdout");
  expect(result.summary.objdiff).toMatchObject({
    kind: "diff",
    compared_symbol_count: 2,
    fully_matched_count: 1,
    partially_matched_count: 1,
  });
  expect(ledger.has(result.parent_evidence_id)).toBe(true);

  const page = await client.callTool(
    {
      name: "inspect_analysis_view",
      arguments: {
        source: {
          kind: "retained-evidence",
          evidence_id: result.parent_evidence_id,
        },
        view: {
          kind: "objdiff",
          collection: "instructions",
          symbol: "differs",
        },
      },
    },
    { toolDefinition: viewSchemas.toolDefinition },
  );
  expect(page.isError).not.toBe(true);
  expect(parseEvidence(page.structuredContent).normalized_result).toMatchObject(
    {
      kind: "objdiff",
      parent_evidence_id: result.parent_evidence_id,
      items: [
        {
          row: 0,
          diff_kind: "replace",
          target: { text: "addiu v0, a0, 1" },
          base: { text: "addiu v0, a0, 2" },
        },
      ],
    },
  );
});

it("rejects summary without retention before launching objdiff", async () => {
  const { client, run } = await connect(false);
  const reply = await client.callTool({
    name: "diff_objects_with_objdiff",
    arguments: {
      operation: "diff",
      target_path: target,
      detail: "summary",
    },
  });
  expect(reply.isError).toBe(true);
  expect(run).not.toHaveBeenCalled();
});

it("refuses an option objdiff may not receive before reading or launching", async () => {
  const { client, run } = await connect();
  const reply = await client.callTool({
    name: "diff_objects_with_objdiff",
    arguments: {
      operation: "diff",
      target_path: target,
      options: { "build.command": "make" },
    },
  });
  expect(reply.isError).toBe(true);
  expect(parseMcpToolError(reply).error).toMatchObject({
    code: "invalid_request",
  });
  expect(run).not.toHaveBeenCalled();
});
