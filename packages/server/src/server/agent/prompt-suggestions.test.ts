import { describe, expect, it, vi } from "vitest";
import { fileURLToPath } from "node:url";
import { buildProviderRegistry } from "./provider-registry.js";
import { AgentManager, type AgentSubscriber } from "./agent-manager.js";
import { PromptSuggestions } from "./prompt-suggestions.js";
import { createTestLogger } from "../../test-utils/test-logger.js";

function fixture(
  options: {
    model?: string | null;
    effort?: string | null;
    missing?: boolean;
    fast?: string;
    wait?: Promise<void>;
    permission?: boolean;
    output?: string;
  } = {},
) {
  let notify: AgentSubscriber = () => {};
  const closeAgent = vi.fn(async () => {});
  const createAgent = vi.fn(async () => {
    await options.wait;
    return {
      id: "helper",
      session: {
        reportedSelection: {
          model: options.model === undefined ? "claude-opus-5-5" : options.model,
          thinkingOptionId: options.effort === undefined ? "medium" : options.effort,
          features: options.missing ? {} : { fast: options.fast ?? "true" },
        },
      },
    };
  });
  const streamAgent = vi.fn(async function* (_id: string, _prompt: string) {
    if (options.permission) {
      yield { type: "permission_requested" };
      return;
    }
    yield {
      type: "timeline",
      item: {
        type: "assistant_message",
        text: options.output ?? '{"suggestion":"Start phase one."}',
      },
    };
    yield { type: "turn_completed", usage: { inputTokens: 40, cacheWriteTokens: 12 } };
  });
  const manager = {
    subscribe: (listener: AgentSubscriber) => {
      notify = listener;
      return () => {};
    },
    getAgent: () => ({ lifecycle: "idle", cwd: "/project", pendingPermissions: new Map() }),
    hasInFlightRun: () => false,
    fetchTimeline: async () => ({
      rows: [
        { item: { type: "user_message", text: "Start phase one after posting." } },
        { item: { type: "tool_call", text: "private tool output" } },
        { item: { type: "assistant_message", text: "Posted." }, turnId: "t" },
      ],
    }),
    createAgent,
    streamAgent,
    closeAgent,
    deleteAgentState: async () => {},
  } as unknown as AgentManager;
  const logger = createTestLogger();
  const info = vi.spyOn(logger, "info");
  const service = new PromptSuggestions(manager, logger, true);
  const finish = (nextTurnPending = false) =>
    notify({
      type: "agent_stream",
      agentId: "a",
      event: { type: "turn_completed", turnId: "t", provider: "claude", nextTurnPending },
    });
  return { service, finish, streamAgent, createAgent, closeAgent, notify, info };
}

describe("next prompt suggestions", () => {
  it.each(["approve", "choose"])(
    "handles a real ACP %s request without changing the active agent",
    async (permission) => {
      const logger = createTestLogger();
      const cli = fileURLToPath(
        new URL("./providers/test-utils/fake-acp-agent.mjs", import.meta.url),
      );
      function provider(scenario: object) {
        return {
          extends: "acp" as const,
          label: "Test ACP",
          command: [process.execPath, cli, JSON.stringify(scenario)],
        };
      }
      const options = [
        ["model", "model", "claude-opus-5-5"],
        ["effort", "thought_level", "medium"],
        ["fast", "other", "true"],
      ].map(([id, category, value]) => ({
        id,
        name: id,
        category,
        type: "select",
        currentValue: value,
        options: [{ name: value, value }],
      }));
      const registry = buildProviderRegistry(logger, {
        providerOverrides: {
          original: provider({ reply: "Posted." }),
          grok: provider({ options, permission, reply: '{"suggestion":"Start phase one."}' }),
        },
      });
      const manager = new AgentManager({
        clients: {
          original: registry.original.createClient(logger),
          grok: registry.grok.createClient(logger),
        },
        logger,
      });
      const service = new PromptSuggestions(manager, logger, true);
      const original = await manager.createAgent(
        { provider: "original", cwd: process.cwd() },
        undefined,
        { workspaceId: undefined },
      );
      try {
        let turnId: string | undefined;
        for await (const event of manager.streamAgent(original.id, "Post the assessment.")) {
          if (event.type === "turn_completed") turnId = event.turnId;
        }
        if (!turnId) throw new Error("Expected a completed turn");
        const transcript = await manager.fetchTimeline(original.id, { direction: "tail" });
        const expected = permission === "choose" ? null : "Start phase one.";
        expect(await service.generate(original.id, turnId)).toBe(expected);
        await vi.waitFor(() =>
          expect(manager.listAgents({ includeInternal: true })).toMatchObject([
            { id: original.id },
          ]),
        );
        expect(await manager.fetchTimeline(original.id, { direction: "tail" })).toEqual(transcript);
        expect(original.pendingPermissions.size).toBe(0);
        expect(original.config.providerOptions?.auto_accept).not.toBe(true);
      } finally {
        service.close();
        await manager.closeAgent(original.id);
      }
    },
  );

  it("shares one generation for a completed turn and uses only conversation text", async () => {
    const { service, finish, streamAgent, createAgent, info } = fixture();
    finish();
    expect(await Promise.all([service.generate("a", "t"), service.generate("a", "t")])).toEqual([
      "Start phase one.",
      "Start phase one.",
    ]);
    expect(createAgent).toHaveBeenCalledOnce();
    expect(createAgent).toHaveBeenCalledWith(
      expect.objectContaining({
        provider: "grok",
        cwd: "/project",
        internal: true,
        providerOptions: { auto_accept: true, fast: "true" },
      }),
      undefined,
      expect.objectContaining({ persistSession: false }),
    );
    expect(streamAgent.mock.calls[0][1]).toContain("Start phase one after posting.");
    expect(streamAgent.mock.calls[0][1]).toContain("Posted.");
    expect(streamAgent.mock.calls[0][1]).not.toContain("private tool output");
    service.report("shown", 121);
    service.report("shown", 155);
    service.report("accepted");
    service.report("dismissed");
    expect(info.mock.calls).toEqual([
      [
        expect.objectContaining({ inputTokens: 40, cacheWriteTokens: 12 }),
        "Prompt suggestion usage",
      ],
      [expect.objectContaining({ shown: 1, displayMs: 121 }), "Prompt suggestion interactions"],
      [expect.objectContaining({ shown: 2, displayMs: 155 }), "Prompt suggestion interactions"],
      [
        expect.objectContaining({ accepted: 1, acceptanceRate: 0.5 }),
        "Prompt suggestion interactions",
      ],
      [
        expect.objectContaining({ dismissed: 1, acceptanceRate: 0.5 }),
        "Prompt suggestion interactions",
      ],
    ]);
    expect(JSON.stringify(info.mock.calls)).not.toMatch(/phase one|Posted|project|agentId|turnId/);
    service.close();
  });
  it("skips disabled, pending, superseded and unknown turns", async () => {
    const { service, finish, createAgent, notify } = fixture();
    service.setEnabled(false);
    finish();
    expect(await service.generate("a", "t")).toBeNull();
    service.setEnabled(true);
    finish(true);
    expect(await service.generate("a", "t")).toBeNull();
    finish();
    expect(await service.generate("a", "other")).toBeNull();
    notify({
      type: "agent_stream",
      agentId: "a",
      event: { type: "turn_started", provider: "claude", turnId: "next" },
    });
    expect(await service.generate("a", "t")).toBeNull();
    expect(createAgent).not.toHaveBeenCalled();
    service.close();
  });

  it.each([
    { model: null },
    { model: "default" },
    { effort: null },
    { effort: "low" },
    { missing: true },
    { fast: "false" },
  ])("sends no conversation with an unconfirmed selection %j", async (options) => {
    const { service, finish, streamAgent, closeAgent } = fixture(options);
    finish();
    expect(await service.generate("a", "t")).toBeNull();
    expect(streamAgent).not.toHaveBeenCalled();
    expect(closeAgent).toHaveBeenCalledWith("helper");
    service.close();
  });

  it.each([
    { permission: true },
    { output: "invalid" },
    { output: '{"suggestion":null}' },
    { output: '{"suggestion":"   "}' },
  ])("closes without retrying and caches a null result %j", async (options) => {
    const { service, finish, streamAgent, closeAgent } = fixture(options);
    finish();
    expect(await service.generate("a", "t")).toBeNull();
    expect(await service.generate("a", "t")).toBeNull();
    expect(streamAgent).toHaveBeenCalledOnce();
    expect(closeAgent).toHaveBeenCalledOnce();
    service.close();
  });

  it.each(["timeout", "disable", "new turn"])(
    "closes a late startup without sending the excerpt after %s",
    async (reason) => {
      vi.useFakeTimers();
      const startup = Promise.withResolvers<void>();
      const { service, finish, streamAgent, createAgent, closeAgent, notify } = fixture({
        wait: startup.promise,
      });
      try {
        finish();
        const pending = service.generate("a", "t");
        await vi.advanceTimersByTimeAsync(1);
        expect(createAgent).toHaveBeenCalledOnce();
        if (reason === "timeout") await vi.advanceTimersByTimeAsync(19_999);
        else if (reason === "disable") service.setEnabled(false);
        else
          notify({
            type: "agent_stream",
            agentId: "a",
            event: { type: "turn_started", provider: "claude", turnId: "next" },
          });
        expect(await pending).toBeNull();
        startup.resolve();
        await vi.advanceTimersByTimeAsync(1);
        expect(streamAgent).not.toHaveBeenCalled();
        expect(closeAgent).toHaveBeenCalledOnce();
      } finally {
        service.close();
        vi.useRealTimers();
      }
    },
  );
});
