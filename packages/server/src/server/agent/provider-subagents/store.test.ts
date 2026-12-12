import { describe, expect, test } from "vitest";
import type { AgentTimelineItem } from "../agent-sdk-types.js";
import { AgentTimeline } from "../timeline/index.js";
import { ProviderSubagentStore } from "./store.js";

function spawningCall(callId: string): AgentTimelineItem {
  return {
    type: "tool_call",
    callId,
    name: "Task",
    status: "completed",
    error: null,
    detail: { type: "unknown", input: null, output: null },
  };
}

describe("ProviderSubagentStore", () => {
  test("keeps provider children and their timelines scoped to the parent agent", async () => {
    const subagents = new ProviderSubagentStore(new AgentTimeline());

    await subagents.apply("parent-a", "codex", {
      type: "upsert",
      id: "child-1",
      title: "Explore",
      cwd: "/workspace/child",
      status: "running",
      timestamp: "2026-07-12T10:00:00.000Z",
    });
    await subagents.apply("parent-a", "codex", {
      type: "timeline",
      id: "child-1",
      item: { type: "assistant_message", text: "Found it." },
      timestamp: "2026-07-12T10:00:01.000Z",
    });
    await subagents.apply("parent-a", "codex", {
      type: "upsert",
      id: "child-1",
      status: "completed",
      timestamp: "2026-07-12T10:00:02.000Z",
    });
    await subagents.apply("parent-b", "claude", {
      type: "upsert",
      id: "child-1",
      title: "Review",
      status: "running",
      timestamp: "2026-07-12T10:00:03.000Z",
    });

    expect(await subagents.list("parent-a")).toEqual([
      expect.objectContaining({
        id: "child-1",
        parentAgentId: "parent-a",
        provider: "codex",
        title: "Explore",
        cwd: "/workspace/child",
        status: "completed",
        createdAt: "2026-07-12T10:00:00.000Z",
        updatedAt: "2026-07-12T10:00:02.000Z",
      }),
    ]);
    expect((await subagents.fetchTimeline("parent-a", "child-1")).rows).toMatchObject([
      {
        seq: 1,
        timestamp: "2026-07-12T10:00:01.000Z",
        item: { type: "assistant_message", text: "Found it." },
      },
    ]);
    expect((await subagents.list("parent-b"))[0]).toMatchObject({
      provider: "claude",
      title: "Review",
    });
    expect(await subagents.deleteParent("parent-a")).toEqual([
      { type: "remove", parentAgentId: "parent-a", subagentId: "child-1" },
    ]);
    expect(await subagents.list("parent-a")).toEqual([]);
    expect(await subagents.list("parent-b")).toHaveLength(1);
  });

  test("appends Claude child replies exactly once when SendMessage resumes an existing child", async () => {
    const store = new ProviderSubagentStore(new AgentTimeline());
    const turn = (id: string) =>
      [
        {
          provider: "claude",
          event: {
            type: "timeline",
            id: "child",
            item: { type: "user_message", text: id, messageId: id },
          },
        },
        {
          provider: "claude",
          event: {
            type: "timeline",
            id: "child",
            item: { type: "assistant_message", text: "Reply " + id },
          },
        },
      ] as const;
    const start = [
      {
        provider: "claude",
        event: { type: "upsert", id: "child", parentSubagentId: "nested", status: "running" },
      },
      ...turn("one"),
    ] as const;
    const resumed = [
      ...start,
      ...turn("two"),
      { provider: "claude", event: { type: "upsert", id: "child", status: "completed" } },
    ] as const;
    await store.applyBatch("parent", [
      start[0],
      {
        provider: "claude",
        event: { type: "timeline", id: "child", item: { type: "user_message", text: "one" } },
      },
      start[2],
    ]);
    expect(await store.applyHistory("parent", [...start, ...turn("two")])).toEqual([]);
    expect(await store.applyHistory("parent", resumed)).toHaveLength(3);
    expect(await store.applyHistory("parent", resumed)).toEqual([]);
    expect((await store.fetchTimeline("parent", "child")).rows).toHaveLength(4);
    expect(await store.get("parent", "child")).toMatchObject({
      status: "completed",
      parentSubagentId: "nested",
    });
  });

  test("matches id-less live Claude resumes in order before appending another CLI reply", async () => {
    const store = new ProviderSubagentStore(new AgentTimeline());
    const id = "reviewer";
    const prompt = (text: string, messageId?: string) =>
      ({
        provider: "claude",
        event: { type: "timeline", id, item: { type: "user_message", text, messageId } },
      }) as const;
    const state = (status: "running" | "completed") =>
      ({
        provider: "claude",
        event: { type: "upsert", id, status },
      }) as const;
    await store.applyBatch("parent", [
      state("running"),
      prompt("Start", "launch"),
      prompt("Check"),
      state("completed"),
    ]);
    const start = [
      state("running"),
      prompt("Start", "launch"),
      prompt("Check", "resumed"),
    ] as const;
    const next = [
      prompt("Check", "again"),
      {
        provider: "claude",
        event: { type: "timeline", id, item: { type: "assistant_message", text: "Checked twice" } },
      },
      state("completed"),
    ] as const;
    expect(
      await store.applyHistory("parent", [
        ...start,
        prompt("Check", "again"),
        { provider: "claude", event: { type: "upsert", id, subtitle: "working" } },
      ]),
    ).toEqual([]);
    expect(
      await store.applyHistory("parent", [start[0], prompt("Start", "other"), start[2], ...next]),
    ).toEqual([]);
    expect(
      await store.applyHistory("parent", [
        start[0],
        start[1],
        prompt("Changed", "resumed"),
        ...next,
      ]),
    ).toEqual([]);
    expect(await store.applyHistory("parent", [...start, ...next])).toHaveLength(3);
    expect(await store.applyHistory("parent", [...start, ...next])).toEqual([]);
    expect((await store.fetchTimeline("parent", id)).rows.at(-1)?.item).toMatchObject({
      text: "Checked twice",
    });
  });

  test("a peer can resume a grandchild without replaying earlier queued deliveries", async () => {
    const store = new ProviderSubagentStore(new AgentTimeline());
    const id = "inner";
    const peer = (callId: string) =>
      ({
        type: "tool_call",
        name: "agent_message",
        callId,
        status: "completed",
        error: null,
        detail: { type: "plain_text", text: "Review again", label: "reviewer", icon: "bot" },
        metadata: { senderTaskId: "sender" },
      }) as const;
    const entry = (item: AgentTimelineItem) =>
      ({ provider: "claude", event: { type: "timeline", id, item } }) as const;
    const done = {
      provider: "claude",
      event: { type: "upsert", id, status: "completed" },
    } as const;
    const initial = [
      {
        provider: "claude",
        event: { type: "upsert", id, parentSubagentId: "outer", status: "running" },
      },
      entry({ type: "user_message", text: "Start", messageId: "launch" }),
      entry({ type: "assistant_message", text: "Initial answer" }),
    ] as const;
    await store.applyBatch("parent", [...initial, done]);
    const history = [
      initial[0],
      initial[1],
      entry(peer("claude-peer:queued")),
      initial[2],
      entry(peer("claude-peer-turn:received")),
      entry({ type: "assistant_message", text: "New answer" }),
      done,
    ];
    expect(await store.applyHistory("parent", history)).toHaveLength(3);
    expect(await store.applyHistory("parent", history)).toEqual([]);
    expect((await store.fetchTimeline("parent", id)).rows.map((row) => row.item)).toMatchObject([
      { text: "Start" },
      { text: "Initial answer" },
      { callId: "claude-peer-turn:received" },
      { text: "New answer" },
    ]);
  });

  test("limits oversized provider child tool output before storage", async () => {
    const subagents = new ProviderSubagentStore(new AgentTimeline());
    const output = "x".repeat(70 * 1024);
    const update = await subagents.apply("parent-a", "opencode", {
      type: "timeline",
      id: "child-1",
      item: {
        type: "tool_call",
        callId: "call-1",
        name: "shell",
        status: "completed",
        error: null,
        detail: { type: "shell", command: "print", output },
      },
    });

    expect(update?.type).toBe("timeline");
    const [row] = (await subagents.fetchTimeline("parent-a", "child-1")).rows;
    expect(row?.item).toMatchObject({
      type: "tool_call",
      detail: { type: "shell", output: expect.stringMatching(/^x+…\[truncated \d+\.\d KB\]$/) },
    });
  });

  test("retires the children of rewound tool calls and drops their late events", async () => {
    const timeline = new AgentTimeline();
    const subagents = new ProviderSubagentStore(timeline);
    const parent = { agentId: "parent-a" };
    await timeline.create(parent, {});
    await timeline.append(parent, [
      { item: { type: "user_message", text: "A", messageId: "a" }, turnId: "t1" },
      { item: spawningCall("call-a"), turnId: "t1" },
      { item: { type: "user_message", text: "B", messageId: "b" }, turnId: "t2" },
      { item: spawningCall("call-b"), turnId: "t2" },
    ]);
    const upsert = (id: string, fields: { toolCallId?: string; parentSubagentId?: string }) =>
      subagents.apply("parent-a", "claude", {
        type: "upsert",
        id,
        status: "running",
        timestamp: "2026-07-12T10:00:00.000Z",
        ...fields,
      });
    await upsert("kept", { toolCallId: "call-a" });
    await upsert("rewound", { toolCallId: "call-b" });
    await upsert("grandchild", { parentSubagentId: "rewound" });
    await subagents.apply("parent-a", "claude", {
      type: "timeline",
      id: "rewound",
      item: { type: "assistant_message", text: "Working on B." },
    });

    const intent = await timeline.beginRewind(parent, "b");
    await timeline.recordRewindCut(parent, intent.id, { kind: "at_target" });
    expect(await timeline.completeRewind(parent, intent.id)).toMatchObject({
      kind: "retired",
      retiredChildIds: ["rewound", "grandchild"],
    });
    expect((await subagents.list("parent-a")).map((subagent) => subagent.id)).toEqual(["kept"]);

    // The retired child's history stays stored; a late event neither revives nor extends it.
    expect(
      await subagents.apply("parent-a", "claude", {
        type: "timeline",
        id: "rewound",
        item: { type: "assistant_message", text: "Late output." },
      }),
    ).toBeNull();
    expect(await upsert("rewound", { toolCallId: "call-b" })).toBeNull();
    expect(
      await subagents.apply("parent-a", "claude", { type: "remove", id: "rewound" }),
    ).toBeNull();
    expect((await subagents.list("parent-a")).map((subagent) => subagent.id)).toEqual(["kept"]);
    expect(
      (await subagents.fetchTimeline("parent-a", "rewound")).rows.map((row) => row.item),
    ).toEqual([{ type: "assistant_message", text: "Working on B." }]);
  });

  test("pages provider history on projected item boundaries", async () => {
    const subagents = new ProviderSubagentStore(new AgentTimeline());
    for (let index = 0; index < 101; index += 1) {
      await subagents.apply("parent-a", "opencode", {
        type: "timeline",
        id: "child-1",
        item: { type: "assistant_message", text: String(index) },
      });
    }

    const page = await subagents.fetchTimeline("parent-a", "child-1", {
      direction: "tail",
      limit: 1,
    });
    expect(page.rows).toHaveLength(1);
    expect(page.rows[0]?.seqStart).toBe(1);
    expect(page.rows[0]?.item).toMatchObject({
      text: Array.from({ length: 101 }, (_, i) => String(i)).join(""),
    });
    expect(page.rows.at(-1)?.seq).toBe(101);
    expect(page.hasOlder).toBe(false);
  });

  test("applyBatch commits consecutive timeline entries for a child in one recordChildEntries call", async () => {
    const timeline = new AgentTimeline();
    let recordCalls = 0;
    const origRecord = timeline.recordChildEntries.bind(timeline);
    timeline.recordChildEntries = ((scope, entries) => {
      recordCalls += 1;
      return origRecord(scope, entries);
    }) as typeof timeline.recordChildEntries;

    const subagents = new ProviderSubagentStore(timeline);
    const updates = await subagents.applyBatch("parent-a", [
      {
        provider: "opencode",
        event: {
          type: "upsert",
          id: "child-1",
          title: "Worker",
          status: "running",
          timestamp: "2026-07-12T10:00:00.000Z",
        },
      },
      ...Array.from({ length: 50 }, (_, index) => ({
        provider: "opencode" as const,
        event: {
          type: "timeline" as const,
          id: "child-1",
          item: {
            type: "assistant_message" as const,
            text: `chunk-${index}`,
            messageId: `m-${index}`,
          },
          timestamp: "2026-07-12T10:00:01.000Z",
        },
      })),
      {
        provider: "opencode",
        event: {
          type: "upsert",
          id: "child-1",
          status: "completed",
          timestamp: "2026-07-12T10:00:02.000Z",
        },
      },
    ]);

    expect(recordCalls).toBe(1);
    expect(updates).toHaveLength(52);
    expect(updates[0]?.type).toBe("upsert");
    expect(updates.at(-1)?.type).toBe("upsert");
    expect((await subagents.fetchTimeline("parent-a", "child-1")).rows).toHaveLength(50);
  });
});
