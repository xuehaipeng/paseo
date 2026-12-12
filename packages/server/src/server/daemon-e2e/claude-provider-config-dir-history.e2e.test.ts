import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import pino from "pino";
import { PARENT_AGENT_ID_LABEL } from "@getpaseo/protocol/agent-labels";
import { createTestAgentClient } from "../test-utils/fake-agent-client.js";
import { ClaudeAgentClient } from "../agent/providers/claude/agent.js";
import fs, {
  readFileSync,
  mkdirSync,
  mkdtempSync,
  utimesSync,
  rmSync,
  writeFileSync,
  symlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { claudeProjectDirSync } from "../agent/providers/claude/project-dir.js";
import { DaemonClient } from "../test-utils/daemon-client.js";
import { createTestPaseoDaemon, type TestPaseoDaemon } from "../test-utils/paseo-daemon.js";

const PROVIDER_ID = "claude-secondary";
const SESSION_ID = "provider-config-dir-session";

function timelineText(entries: ReadonlyArray<{ item: { type: string; text?: string } }>): string {
  return entries
    .filter(
      (entry): entry is { item: { type: "user_message" | "assistant_message"; text: string } } =>
        entry.item.type === "user_message" || entry.item.type === "assistant_message",
    )
    .map((entry) => entry.item.text)
    .join("\n");
}

describe("daemon E2E - Claude history lives in the provider's CLAUDE_CONFIG_DIR", () => {
  let tempRoot: string;
  let paseoHomeRoot: string;
  let providerConfigDir: string;
  let cwd: string;
  let prevClaudeConfigDir: string | undefined;
  let daemon: TestPaseoDaemon | undefined;
  let client: DaemonClient | undefined;

  beforeEach(() => {
    tempRoot = mkdtempSync(path.join(tmpdir(), "claude-provider-config-dir-"));
    paseoHomeRoot = path.join(tempRoot, "paseo-home");
    providerConfigDir = path.join(tempRoot, "custom-claude-dir");
    cwd = path.join(tempRoot, "repo");
    mkdirSync(paseoHomeRoot, { recursive: true });
    mkdirSync(cwd, { recursive: true });

    const projectDir = claudeProjectDirSync(cwd, { configDir: providerConfigDir });
    mkdirSync(projectDir, { recursive: true });
    writeFileSync(
      path.join(projectDir, `${SESSION_ID}.jsonl`),
      [
        {
          type: "user",
          uuid: "user-uuid-1",
          sessionId: SESSION_ID,
          cwd,
          message: { role: "user", content: "hello from the custom config dir" },
        },
        {
          type: "assistant",
          sessionId: SESSION_ID,
          cwd,
          message: { role: "assistant", content: "reply from the custom config dir" },
        },
        { type: "custom-title", customTitle: "Renamed provider session", sessionId: SESSION_ID },
      ]
        .map((entry) => `${JSON.stringify(entry)}\n`)
        .join(""),
      "utf8",
    );

    // The daemon's own environment does not name the directory; only the provider's env does.
    prevClaudeConfigDir = process.env.CLAUDE_CONFIG_DIR;
    delete process.env.CLAUDE_CONFIG_DIR;
  });

  afterEach(async () => {
    await client?.close().catch(() => undefined);
    await daemon?.close().catch(() => undefined);
    client = undefined;
    daemon = undefined;
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    rmSync(tempRoot, { recursive: true, force: true });
    if (prevClaudeConfigDir === undefined) {
      delete process.env.CLAUDE_CONFIG_DIR;
    } else {
      process.env.CLAUDE_CONFIG_DIR = prevClaudeConfigDir;
    }
  }, 60_000);

  async function startDaemon(provider?: ClaudeAgentClient): Promise<DaemonClient> {
    daemon = await createTestPaseoDaemon({
      paseoHomeRoot,
      cleanup: false,
      ...(provider
        ? { agentClients: { claude: provider, codex: createTestAgentClient("codex") } }
        : {}),
      providerOverrides: {
        [PROVIDER_ID]: {
          extends: "claude",
          label: "Claude (secondary)",
          env: { CLAUDE_CONFIG_DIR: providerConfigDir },
        },
      },
    });
    client = new DaemonClient({ url: `ws://127.0.0.1:${daemon.port}/ws` });
    await client.connect();
    await client.fetchAgents({ subscribe: {} });
    return client;
  }

  async function stopDaemon(): Promise<void> {
    await client?.close();
    await daemon?.close();
    client = undefined;
    daemon = undefined;
  }

  test("searches shared Claude history beyond the import cap and fills pages after filtering", async () => {
    vi.stubEnv("HOME", tempRoot);
    vi.stubEnv("XDG_CONFIG_HOME", tempRoot);
    vi.stubEnv("APPDATA", tempRoot);
    const project = claudeProjectDirSync(cwd, { configDir: providerConfigDir });
    function transcript(index: number, content: string, fields = {}) {
      const sessionId = "00000000-0000-4000-8000-" + String(index).padStart(12, "0");
      const file = path.join(project, sessionId + ".jsonl");
      writeFileSync(
        file,
        JSON.stringify({ type: "user", sessionId, cwd, message: { content }, ...fields }),
      );
      utimesSync(file, index, index);
      return sessionId;
    }
    const oldest = transcript(1, "Find my invoice draft\n" + "x".repeat(1000) + " private suffix");
    for (let i = 2; i <= 505; i++) transcript(i, "Ordinary conversation " + i);
    transcript(506, "Generate metadata for a coding agent based on the user prompt. Invoice");
    transcript(507, "Invoice subagent", { isSidechain: true });
    transcript(508, "Invoice in another workspace", { cwd: tempRoot });
    const queryFactory = vi.fn(() => {
      throw new Error("Discovery must not launch a query");
    });
    const connection = await startDaemon(
      new ClaudeAgentClient({
        logger: pino({ level: "silent" }),
        runtimeSettings: { env: { CLAUDE_CONFIG_DIR: providerConfigDir } },
        resolveBinary: async () => process.execPath,
        resolveVersion: async () => "2.1.346",
        queryFactory,
      }),
    );
    const reads = vi.spyOn(fs, "createReadStream");
    const request = { sharedClaude: true, cwd, limit: 2 };
    const search = await connection.fetchRecentProviderSessions({ ...request, query: " INVOICE " });
    expect(search.providerErrors ?? []).toEqual([]);
    expect(search.entries).toEqual([
      expect.objectContaining({
        providerHandleId: oldest,
        firstPromptPreview: null,
        lastPromptPreview: null,
      }),
    ]);
    expect(search.entries[0]?.title).toHaveLength(160);
    expect(JSON.stringify(search.entries)).not.toContain("private suffix");
    reads.mockClear();
    const again = await connection.fetchRecentProviderSessions({ ...request, query: oldest });
    expect(again.entries).toEqual(search.entries);
    expect(reads.mock.calls.filter(([file]) => String(file).startsWith(project))).toHaveLength(0);
    const recent = await connection.fetchRecentProviderSessions(request);
    expect(recent.entries.map((entry) => entry.title)).toEqual([
      "Ordinary conversation 505",
      "Ordinary conversation 504",
    ]);
    expect(queryFactory).not.toHaveBeenCalled();
  });

  function handoffFixture() {
    const nativeId = "00000000-0000-4000-8000-000000000123";
    const executable = path.join(tempRoot, "claude");
    writeFileSync(
      executable,
      "#!/bin/sh\ncase \"$1\" in\n agents) echo '[]';;\n --desktop) exit 1;;\n *) echo '2.1.346';;\nesac\n",
      { mode: 0o755 },
    );
    const provider = new ClaudeAgentClient({
      logger: pino({ level: "silent" }),
      resolveBinary: async () => executable,
      resolveVersion: async () => "2.1.346",
      runtimeSettings: {
        env: { CLAUDE_CONFIG_DIR: providerConfigDir },
        command: { mode: "replace", argv: [executable] },
      },
      queryFactory() {
        throw new Error("Reading and transferring history must not start a query");
      },
    });
    const file = path.join(
      claudeProjectDirSync(cwd, { configDir: providerConfigDir }),
      nativeId + ".jsonl",
    );
    const turn = (i: number) =>
      [
        {
          type: "user",
          uuid: "prompt" + i,
          parentUuid: i === 1 ? null : "reply" + (i - 1),
          message: { role: "user", content: "question " + i },
        },
        {
          type: "assistant",
          uuid: "reply" + i,
          parentUuid: "prompt" + i,
          message: { role: "assistant", content: "answer " + i, stop_reason: "end_turn" },
        },
      ]
        .map((entry) => JSON.stringify({ ...entry, sessionId: nativeId, cwd }) + "\n")
        .join("");

    writeFileSync(file, turn(1));
    return { nativeId, executable, provider, file, turn };
  }

  test.skipIf(process.platform === "win32")(
    "keeps Claude in Paseo while a grandchild needs approval or has a Stop-held message",
    async () => {
      const { provider, nativeId, file, turn } = handoffFixture();
      const c = await startDaemon(provider);
      const agent = await c.importAgent({
        providerId: "claude",
        providerHandleId: nativeId,
        cwd,
        sharedClaude: true,
        newWorkspace: true,
      });
      const manager = daemon!.daemon.agentManager;
      const delegate = (parent: string) =>
        manager.createAgent({ provider: "codex", cwd, modeId: "always-ask" }, undefined, {
          workspaceId: agent.workspaceId,
          labels: { [PARENT_AGENT_ID_LABEL]: parent },
        });
      const child = await delegate(agent.id);
      const grandchild = await delegate(child.id);
      await manager.closeAgent(child.id);
      const transfer = (target: "desktop" | "terminal" | "sync" | "paseo") =>
        c.transferClaudeSession(agent.id, nativeId, target);
      const blocked = {
        released: false,
        error: expect.stringMatching(/pending messages, approvals and child tasks/),
      };
      await c.sendMessage(
        grandchild.id,
        'Request approval to run the command `printf "ok" > permission.txt`.',
      );
      const waiting = await c.waitForFinish(grandchild.id, 10000);
      expect(waiting.final?.pendingPermissions).toHaveLength(1);
      expect(await transfer("desktop")).toMatchObject(blocked);
      expect(manager.getPendingPermissions(grandchild.id)).toHaveLength(1);
      expect(manager.getAgent(agent.id)).not.toBeNull();

      await c.sendMessage(grandchild.id, "Keep this queued", { activeTurnBehavior: "queue" });
      await c.cancelAgent(grandchild.id);
      await expect.poll(() => manager.getAgent(grandchild.id)?.lifecycle).toBe("idle");
      const queued = await c.listAgentQueue(grandchild.id);
      expect(queued.held).toBe(true);
      expect(queued.items).toMatchObject([{ text: "Keep this queued" }]);
      expect(await transfer("terminal")).toMatchObject(blocked);
      await manager.closeAgent(agent.id);
      expect(await transfer("desktop")).toMatchObject(blocked);
      expect(await c.withdrawAgentQueueItem(grandchild.id, queued.items[0].id)).toMatchObject({
        withdrawn: true,
      });
      expect(await transfer("desktop")).toMatchObject({
        error: expect.stringMatching(/Desktop/),
        released: true,
      });
      expect(await transfer("sync")).toMatchObject({ released: true, error: null });
      await expect(c.sendMessage(agent.id, "do not reopen")).rejects.toThrow(/Continue in Paseo/);
      expect(manager.getAgent(agent.id)).toBeNull();
      expect(await transfer("paseo")).toMatchObject({ released: false, error: null });
      expect(await transfer("terminal")).toMatchObject({ released: true, error: null });
      expect(manager.getAgent(grandchild.id)).not.toBeNull();
      expect(readFileSync(file, "utf8")).toBe(turn(1));
    },
    30000,
  );

  test.skipIf(process.platform === "win32")(
    "shares a single Claude session across clients, release, restart and return",
    async () => {
      const { nativeId, executable, provider, file, turn } = handoffFixture();
      const children = path.join(path.dirname(file), nativeId, "subagents");
      mkdirSync(children, { recursive: true });
      const childFile = path.join(children, "agent-native-child.jsonl");
      writeFileSync(
        path.join(children, "agent-native-child.meta.json"),
        JSON.stringify({ toolUseId: "task-1" }),
      );
      const childTurn = (i: number) =>
        [
          { type: "user", uuid: "child-u" + i, message: { role: "user", content: "request " + i } },
          {
            type: "assistant",
            uuid: "child-a" + i,
            message: { role: "assistant", content: "result " + i, stop_reason: "end_turn" },
          },
        ]
          .map(
            (row) =>
              JSON.stringify({
                ...row,
                isSidechain: true,
                agentId: "native-child",
                sessionId: nativeId,
              }) + "\n",
          )
          .join("");
      writeFileSync(childFile, childTurn(1));
      const first = await startDaemon(provider);
      const second = new DaemonClient({ url: "ws://127.0.0.1:" + daemon!.port + "/ws" });
      await second.connect();
      const request = {
        providerId: "claude",
        providerHandleId: nativeId,
        cwd,
        sharedClaude: true,
        newWorkspace: true,
      };
      const recent = await first.fetchRecentProviderSessions({ cwd, sharedClaude: true });
      expect(recent.entries.map((e) => e.providerHandleId)).toEqual([nativeId]);
      expect(recent.entries[0].firstPromptPreview).toBeNull();
      await expect(first.importAgent({ ...request, cwd: tempRoot })).rejects.toThrow(
        /does not belong/,
      );
      const [a, b] = await Promise.all([
        first.importAgent(request),
        second.importAgent(request),
      ]).finally(() => second.close());
      expect(a.id).toBe(b.id);
      expect(a.persistence?.metadata ?? {}).not.toHaveProperty("claudeSessionScope");
      expect(await first.transferClaudeSession(a.id, nativeId, "sync")).toMatchObject({
        error: null,
        released: false,
      });
      // The last reply UUID alone cannot identify the snapshot. A rewritten
      // earlier prompt must go through the same divergence checks on reconnect.
      writeFileSync(file, turn(1).replace("question 1", "different!"));
      expect(await first.transferClaudeSession(a.id, nativeId, "sync")).toMatchObject({
        error: expect.stringMatching(/changed branches/),
        released: false,
      });
      writeFileSync(file, turn(1));
      expect(await first.transferClaudeSession(a.id, nativeId, "sync")).toMatchObject({
        error: null,
        released: false,
      });
      expect((await first.fetchRecentProviderSessions({ sharedClaude: true })).entries).toEqual([]);
      expect(await first.transferClaudeSession(a.id, nativeId, "terminal")).toMatchObject({
        error: null,
        released: true,
      });
      expect(readFileSync(file, "utf8")).toBe(turn(1));
      await stopDaemon();
      const again = await startDaemon(provider);
      expect(await again.transferClaudeSession(a.id, nativeId, "sync")).toMatchObject({
        error: null,
        released: true,
      });
      await expect(again.sendMessage(a.id, "must not launch a new writer")).rejects.toThrow(
        /Continue in Paseo/,
      );
      writeFileSync(file, turn(1).replace("question 1", "divergent prompt"));
      expect(await again.transferClaudeSession(a.id, nativeId, "paseo")).toMatchObject({
        error: expect.stringMatching(/changed branches/),
        released: true,
      });
      writeFileSync(file, turn(1) + '{"type":"user"');
      expect(await again.transferClaudeSession(a.id, nativeId, "paseo")).toMatchObject({
        error: expect.stringMatching(/complete reply/),
        released: true,
      });
      const task =
        JSON.stringify({
          type: "assistant",
          sessionId: nativeId,
          cwd,
          message: {
            role: "assistant",
            content: [
              {
                type: "tool_use",
                name: "Task",
                id: "task-1",
                input: { subagent_type: "general-purpose", description: "Read the docs" },
              },
            ],
            stop_reason: "tool_use",
          },
        }) + "\n";
      const extended =
        turn(1) + turn(2).replace('{"type":"assistant"', task + '{"type":"assistant"');
      writeFileSync(file, extended);
      expect(await again.transferClaudeSession(a.id, nativeId, "paseo")).toMatchObject({
        error: null,
        released: false,
      });
      expect((await again.listProviderSubagents(a.id)).subagents).toMatchObject([
        { id: "task-1", status: "completed" },
      ]);
      writeFileSync(childFile, childTurn(1) + childTurn(2));
      expect(await again.transferClaudeSession(a.id, nativeId, "sync")).toMatchObject({
        error: null,
        released: false,
      });
      const child = await again.fetchProviderSubagentTimeline(a.id, "task-1");
      expect(timelineText(child.rows)).toBe("request 1\nresult 1\nrequest 2\nresult 2");
      const history = await again.fetchAgentTimeline(a.id, {
        direction: "tail",
        limit: 0,
        projection: "canonical",
      });
      expect(timelineText(history.entries)).toBe("question 1\nanswer 1\nquestion 2\nanswer 2");
      expect(await again.transferClaudeSession(a.id, nativeId, "desktop")).toMatchObject({
        error: expect.stringMatching(/Desktop/),
        released: true,
      });
      expect(readFileSync(file, "utf8")).toBe(extended);
      // A Desktop spare can still own this UUID while agents --json reports [].
      const sessions = path.join(providerConfigDir, "sessions");
      mkdirSync(sessions);
      const pidFile = path.join(sessions, process.pid + ".json");
      const writer = JSON.stringify({
        pid: process.pid,
        sessionId: nativeId,
        entrypoint: "claude-desktop",
        spare: true,
      });
      writeFileSync(pidFile, writer);
      await expect(again.transferClaudeSession(a.id, nativeId, "paseo")).resolves.toMatchObject({
        error: expect.stringMatching(/open in Claude/),
        released: true,
      });
      expect(readFileSync(pidFile, "utf8")).toBe(writer);
      rmSync(pidFile);
      writeFileSync(path.join(sessions, "unrelated.key"), "not metadata");
      symlinkSync(path.join(sessions, "unrelated.key"), pidFile);
      await expect(again.transferClaudeSession(a.id, nativeId, "paseo")).resolves.toMatchObject({
        error: null,
        released: false,
      });
      // Reconnect with only part of the next turn on disk. The first complete
      // snapshot should append once, and a later native rewind must preserve it.
      const reconnected = new DaemonClient({ url: "ws://127.0.0.1:" + daemon!.port + "/ws" });
      await reconnected.connect();
      const continued = extended + turn(3);
      try {
        const sync = () => reconnected.transferClaudeSession(a.id, nativeId, "sync");
        const text = async () =>
          timelineText(
            (
              await reconnected.fetchAgentTimeline(a.id, {
                direction: "tail",
                limit: 0,
                projection: "canonical",
              })
            ).entries,
          );
        const previous = timelineText(history.entries);
        writeFileSync(file, continued.slice(0, -5));
        expect(await sync()).toMatchObject({ error: expect.stringMatching(/complete reply/) });
        expect(await text()).toBe(previous);
        writeFileSync(file, continued);
        expect(await sync()).toMatchObject({ error: null });
        expect(await sync()).toMatchObject({ error: null });
        const current = previous + "\nquestion 3\nanswer 3";
        expect(await text()).toBe(current);
        writeFileSync(file, turn(1));
        expect(await sync()).toMatchObject({ error: expect.stringMatching(/changed branches/) });
        expect(await text()).toBe(current);
        writeFileSync(file, continued);
        expect(await sync()).toMatchObject({ error: null });
      } finally {
        await reconnected.close();
      }
      // Claude refuses --desktop with redirected output, even when already signed in.
      writeFileSync(
        executable,
        [
          "#!/bin/sh",
          'if [ "$1" = agents ]; then echo "[]"; exit 0; fi',
          "test -t 0 && test -t 1 && test -t 2 || exit 1",
          'test . -ef "' + cwd + '" || exit 2',
          'test "$CLAUDE_CONFIG_DIR" = "' + providerConfigDir + '" || exit 3',
          'test "$1" = --desktop && test "$2" = --resume && test "$3" = "' +
            nativeId +
            '" || exit 4',
          'echo "opening"',
        ].join("\n"),
      );
      expect(await again.transferClaudeSession(a.id, nativeId, "desktop")).toMatchObject({
        error: null,
        released: true,
      });
      expect(readFileSync(file, "utf8")).toBe(continued);
    },
    60000,
  );

  test.skipIf(process.platform === "win32")(
    "keeps Desktop history readable until the saved environment is available again",
    async () => {
      vi.stubEnv("HOME", tempRoot);
      vi.stubEnv("XDG_CONFIG_HOME", tempRoot);
      const desktop = path.join(
        tempRoot,
        ...(process.platform === "darwin" ? ["Library", "Application Support"] : []),
        "Claude",
      );
      const records = path.join(desktop, "claude-code-sessions", "account", "org");
      mkdirSync(records, { recursive: true });
      const nativeId = "00000000-0000-4000-8000-000000000422";
      writeFileSync(
        path.join(providerConfigDir, ".claude.json"),
        JSON.stringify({
          oauthAccount: {
            accountUuid: "account",
            organizationUuid: "org",
            emailAddress: "local@example.invalid",
          },
        }),
      );
      const executable = path.join(tempRoot, "claude");
      writeFileSync(
        executable,
        [
          "#!/bin/sh",
          'case "$1" in',
          ' auth) echo \'{"loggedIn":true,"orgId":"org","email":"local@example.invalid"}\';;',
          " agents) echo '[]';;",
          " *) echo '2.1.346';;",
          "esac",
        ].join("\n"),
        { mode: 0o755 },
      );
      const provider = new ClaudeAgentClient({
        logger: pino({ level: "silent" }),
        resolveBinary: async () => executable,
        resolveVersion: async () => "2.1.346",
        runtimeSettings: {
          env: { CLAUDE_CONFIG_DIR: providerConfigDir, PASEO_TEST_REGION: "local" },
          command: { mode: "replace", argv: [executable] },
        },
        queryFactory() {
          throw new Error("unexpected SDK launch");
        },
      });
      const record = JSON.stringify({
        sessionId: "local_test",
        cwd,
        cliSessionId: nativeId,
        startedFromEnvironmentId: "desk",
      });
      const recordPath = path.join(records, "local_test.json");
      writeFileSync(recordPath, record);
      const file = path.join(
        claudeProjectDirSync(cwd, { configDir: providerConfigDir }),
        nativeId + ".jsonl",
      );
      const transcript = [
        {
          type: "user",
          uuid: "q",
          parentUuid: null,
          message: { role: "user", content: "saved question" },
        },
        {
          type: "assistant",
          uuid: "a",
          parentUuid: "q",
          message: { role: "assistant", content: "saved reply", stop_reason: "end_turn" },
        },
      ]
        .map((row) => JSON.stringify({ ...row, cwd, sessionId: nativeId }) + "\n")
        .join("");
      writeFileSync(file, transcript);
      // The workspace directory disappeared after the last Desktop turn.
      rmSync(cwd, { recursive: true });
      const c = await startDaemon(provider);
      const list = await c.fetchRecentProviderSessions({ sharedClaude: true, cwd });
      expect(list.entries.map((e) => e.providerHandleId)).toEqual([nativeId]);
      const agent = await c.importAgent({
        providerId: "claude",
        providerHandleId: nativeId,
        cwd,
        sharedClaude: true,
        newWorkspace: true,
      });
      const sync = () => c.transferClaudeSession(agent.id, nativeId, "sync");
      expect(agent.persistence?.metadata ?? {}).not.toHaveProperty("claudeEnvironmentRevision");
      expect((await sync()).error).toMatch(/read.only.*environment/i);
      const history = await c.fetchAgentTimeline(agent.id, {
        direction: "tail",
        limit: 0,
        projection: "canonical",
      });
      expect(timelineText(history.entries)).toBe("saved question\nsaved reply");
      const presetPath = path.join(desktop, "ccd-session-presets.json");
      const save = (region: string) =>
        writeFileSync(
          presetPath,
          JSON.stringify({
            byAccount: {
              account: {
                presets: [
                  {
                    id: "desk",
                    name: "Design",
                    target: { kind: "local", cwd },
                    settings: {
                      modelId: "claude-sonnet-4-6",
                      effort: "high",
                      env: { PASEO_TEST_REGION: region },
                    },
                  },
                ],
              },
            },
          }),
        );
      save("local");
      expect((await sync()).error).toMatch(/read.only.*folder/i);
      mkdirSync(cwd);
      save("private-value");
      const mismatch = await c.transferClaudeSession(agent.id, nativeId, "paseo");
      expect(mismatch.error).toMatch(/read.only.*variable/i);
      expect(JSON.stringify([agent, mismatch, history])).not.toMatch(
        /private-value|PASEO_TEST_REGION/,
      );
      save("local");
      expect(await c.transferClaudeSession(agent.id, nativeId, "paseo")).toMatchObject({
        error: null,
        released: false,
      });
      expect((await c.fetchAgent(agent.id))?.agent).toMatchObject({
        model: "claude-sonnet-4-6",
        thinkingOptionId: "high",
      });
      expect(readFileSync(recordPath, "utf8")).toBe(record);
      expect(readFileSync(file, "utf8")).toBe(transcript);
    },
    60000,
  );

  test("an agent's timeline survives a daemon restart", async () => {
    const firstClient = await startDaemon();
    const agent = await firstClient.importAgent({
      provider: PROVIDER_ID,
      sessionId: SESSION_ID,
      cwd,
    });
    expect(agent.title).toBe("Renamed provider session");
    await stopDaemon();

    const restartedClient = await startDaemon();
    const timeline = await restartedClient.fetchAgentTimeline(agent.id, {
      direction: "tail",
      limit: 0,
      projection: "canonical",
    });

    const text = timelineText(timeline.entries);
    expect(text).toContain("hello from the custom config dir");
    expect(text).toContain("reply from the custom config dir");
  }, 60_000);

  test("the import list finds the provider's sessions", async () => {
    const daemonClient = await startDaemon();
    const recent = await daemonClient.fetchRecentProviderSessions({
      cwd,
      providers: [PROVIDER_ID],
    });

    expect(recent.entries.map((entry) => entry.providerHandleId)).toContain(SESSION_ID);
  }, 60_000);
});
