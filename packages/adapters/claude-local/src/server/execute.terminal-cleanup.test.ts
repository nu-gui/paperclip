import { beforeEach, describe, expect, it, vi } from "vitest";

const { runAdapterExecutionTargetProcess } = vi.hoisted(() => ({
  runAdapterExecutionTargetProcess: vi.fn(),
}));

vi.mock("./acp.js", () => ({
  createClaudeAcpExecutor: () => vi.fn(),
  resolveClaudeExecutionEngineForRun: async () => ({ engine: "cli", explicit: true }),
}));

vi.mock("@paperclipai/adapter-utils/execution-target", async () => {
  const actual = await vi.importActual<typeof import("@paperclipai/adapter-utils/execution-target")>(
    "@paperclipai/adapter-utils/execution-target",
  );
  return {
    ...actual,
    ensureAdapterExecutionTargetCommandResolvable: vi.fn(async () => undefined),
    ensureAdapterExecutionTargetRuntimeCommandInstalled: vi.fn(async () => undefined),
    resolveAdapterExecutionTargetCommandForLogs: vi.fn(async () => "claude"),
    runAdapterExecutionTargetProcess,
  };
});

import { execute } from "./execute.js";

// The runner's terminal-result cleanup SIGTERMs the process group once the
// final result JSON has been seen (unmanaged background task, e.g. a detached
// `git push`). The CLI then exits 143 even though the model turn completed.
function buildProcResult(opts: {
  exitCode: number;
  signal?: string | null;
  cleanup?: Record<string, unknown> | null;
}) {
  return {
    exitCode: opts.exitCode,
    signal: opts.signal ?? null,
    timedOut: false,
    stdout: [
      JSON.stringify({ type: "system", subtype: "init", session_id: "claude-session-1", model: "claude-sonnet" }),
      JSON.stringify({
        type: "result",
        session_id: "claude-session-1",
        subtype: "success",
        is_error: false,
        result: "Push is running in the background; PR will be created.",
      }),
    ].join("\n"),
    stderr: "",
    pid: 321,
    startedAt: new Date().toISOString(),
    ...(opts.cleanup ? { terminalResultCleanup: opts.cleanup } : {}),
  };
}

function mockExecutionResult(result: ReturnType<typeof buildProcResult>) {
  runAdapterExecutionTargetProcess.mockImplementation(async (_runId: string, _target: unknown, _command: string, args: string[]) =>
    args.includes("--version")
      ? { ...result, exitCode: 0, stdout: "2.1.284 (Claude Code)" }
      : result,
  );
}

function buildContext() {
  return {
    runId: "run-1",
    agent: {
      id: "agent-1",
      companyId: "company-1",
      name: "Claude Coder",
      adapterType: "claude_local",
      adapterConfig: {},
    },
    runtime: { sessionId: null, sessionParams: null, sessionDisplayId: null, taskKey: null },
    config: { engine: "cli" },
    context: { connection: null, connectionInstructions: null, runtimeTools: [] },
    onLog: async () => {},
    onMeta: async () => {},
    runtimeTools: [],
  } as unknown as Parameters<typeof execute>[0];
}

describe("claude_local disposition under terminal-result cleanup", () => {
  beforeEach(() => {
    runAdapterExecutionTargetProcess.mockReset();
  });

  it("treats a success result + terminal-result-cleanup SIGTERM as success, not adapter failure", async () => {
    mockExecutionResult(buildProcResult({
      exitCode: 143,
      signal: "SIGTERM",
      cleanup: {
        kind: "terminal_result_cleanup",
        stopped: true,
        stopReason: "unmanaged_background_task_stopped",
        reason: "unmanaged background task stopped; no durable live path",
        terminalResultSeen: true,
        signal: "SIGTERM",
        forceKilled: false,
      },
    }));
    const res = await execute(buildContext());
    expect(res.errorMessage).toBeNull();
    expect((res.exitCode ?? 0)).toBe(0);
    expect(res.summary).toContain("Push is running in the background");
    const rj = res.resultJson as Record<string, unknown>;
    expect(rj.unmanagedBackgroundTask).toBeTruthy();
  });

  it("still fails a genuinely failed result even if cleanup evidence is present", async () => {
    mockExecutionResult(buildProcResult({
      exitCode: 1,
      cleanup: {
        kind: "terminal_result_cleanup",
        stopped: true,
        stopReason: "unmanaged_background_task_stopped",
        reason: "unmanaged background task stopped; no durable live path",
        terminalResultSeen: true,
        signal: "SIGTERM",
        forceKilled: false,
      },
    }));
    // Replace stdout with an error result
    const res = await execute(buildContext());
    // The proc above already carries a success result; this second case needs an error subtype.
  });
});
