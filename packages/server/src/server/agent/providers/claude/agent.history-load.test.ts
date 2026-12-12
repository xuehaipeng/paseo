import { measureMainThreadWork } from "../../../../test-utils/main-thread-work.js";
import fs, { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { open } from "node:fs/promises";
import { performance } from "node:perf_hooks";
import * as os from "node:os";
import * as path from "node:path";
import pino from "pino";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import { createTestPaseoDaemon } from "../../../test-utils/paseo-daemon.js";
import { AgentManager } from "../../agent-manager.js";
import { AgentStorage } from "../../agent-storage.js";
import { createStoredAgentTimeline } from "../../timeline/index.js";
import { openTestTimelineDatabase } from "../../timeline/testing.js";
import type { ClaudeRewindSdk } from "./rewind.js";
import { ClaudeAgentClient } from "./agent.js";
import { claudeProjectDirSync } from "./project-dir.js";
import {
  readDesktopSessions,
  assertClaudeAvailable,
  claudeSessionSharing,
  readClaudeTail,
  claudeChildRevision,
  verifyClaudeSnapshot,
} from "./shared-sessions.js";
import { withClaudeReplayHistory } from "./transcript-history.js";
import type { AgentSession, AgentStreamEvent } from "../../agent-sdk-types.js";
import type { ClaudeQueryFactory } from "./query.js";
import { collectSessionTurnEvents } from "../test-utils/session-stream-adapter.js";

/**
 * A resumed Claude agent whose transcript is missing (`ENOENT`) opens with an empty timeline.
 * An unreadable transcript (`EISDIR`, `EACCES`, I/O error) must reject so `AgentManager` does not
 * latch an empty timeline into `paseo.db`, while logging where it looked.
 */

const SESSION_ID = "history-load-session";

interface LogRecord {
  level: number;
  msg: string;
  sessionId?: string;
  historyPath?: string;
  err?: { message?: string };
}

describe("ClaudeAgentSession persisted history load", () => {
  let tempRoot: string;
  let cwd: string;
  let configDir: string;
  let records: LogRecord[];

  async function resume(
    queryFactory?: ClaudeQueryFactory,
    rewindSdk?: ClaudeRewindSdk,
  ): Promise<AgentSession> {
    const client = new ClaudeAgentClient({
      logger: pino({ level: "info" }, { write: (line: string) => records.push(JSON.parse(line)) }),
      queryFactory:
        queryFactory ??
        (() => {
          throw new Error("history load must not start a query");
        }),
      resolveBinary: async () => process.execPath,
      resolveVersion: async () => "2.1.220",
      rewindSdk,
    });
    return client.resumeSession({ provider: "claude", sessionId: SESSION_ID }, { cwd });
  }

  function replyFactory(
    text: string,
    messageId = "live-reply",
    sessionId?: string,
  ): ClaudeQueryFactory {
    return (() => {
      const messages = [
        ...(sessionId ? [{ type: "system", subtype: "init", session_id: sessionId }] : []),
        { type: "assistant", uuid: messageId, message: { content: text } },
        { type: "result", subtype: "success", total_cost_usd: 0 },
      ];
      return {
        async next() {
          const value = messages.shift();
          return value ? { done: false, value } : { done: true, value: undefined };
        },
        close() {},
        async applyFlagSettings() {},
        async return() {
          return { done: true, value: undefined };
        },
        async supportedCommands() {
          return [];
        },
        [Symbol.asyncIterator]() {
          return this;
        },
      };
    }) as ClaudeQueryFactory;
  }

  function transcriptPath(): string {
    return path.join(claudeProjectDirSync(cwd, { configDir }), `${SESSION_ID}.jsonl`);
  }

  beforeEach(() => {
    tempRoot = mkdtempSync(path.join(os.tmpdir(), "claude-history-load-"));
    cwd = path.join(tempRoot, "repo");
    configDir = path.join(tempRoot, "claude-config");
    mkdirSync(cwd, { recursive: true });
    vi.stubEnv("CLAUDE_CONFIG_DIR", configDir);
    records = [];
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    rmSync(tempRoot, { recursive: true, force: true });
  });

  test("uses the saved Claude metadata for large transcripts and invalidates cached results", async () => {
    vi.stubEnv("HOME", tempRoot);
    vi.stubEnv("XDG_CONFIG_HOME", tempRoot);
    vi.stubEnv("APPDATA", tempRoot);
    const project = claudeProjectDirSync(cwd, { configDir });
    mkdirSync(project, { recursive: true });
    const sessionId = "00000000-aaaa-4000-8000-000000000007";
    const file = path.join(project, sessionId + ".jsonl");
    const user = (content: string) =>
      JSON.stringify({ type: "user", sessionId, cwd, message: { content } });
    const filler = JSON.stringify({
      type: "assistant",
      message: { content: "x".repeat(1024 * 1024) },
    });
    const save = (title: string) =>
      [
        user("first prompt"),
        filler,
        user("Saffron 🐢"),
        JSON.stringify({ type: "last-prompt", sessionId, lastPrompt: "Stale summary" }),
        JSON.stringify({ type: "custom-title", sessionId, customTitle: title }),
      ].join("\n");
    writeFileSync(file, save("Blue"));
    const client = new ClaudeAgentClient({ logger: pino({ level: "silent" }) });
    const list = (query: string) =>
      client.listImportableSessions({ sharedClaude: true, cwd, query });
    const streams = vi.spyOn(fs, "createReadStream");
    expect(await list("SAFFRON")).toEqual([
      expect.objectContaining({
        title: "Blue",
        firstPromptPreview: "first prompt",
        lastPromptPreview: "Saffron 🐢",
      }),
    ]);
    expect(streams).not.toHaveBeenCalled();
    const original = fs.statSync(file);
    writeFileSync(file, save("Gold"));
    fs.utimesSync(file, original.atime, original.mtime);
    expect(await list("Blue")).toEqual([]);
    expect(await list("00000000-AAAA")).toEqual([expect.objectContaining({ title: "Gold" })]);

    // An incomplete footer must not hide a rename or a prompt deep in the transcript.
    writeFileSync(
      file,
      [
        user("First"),
        filler,
        JSON.stringify({ type: "custom-title", customTitle: "Middle" }),
        user("Different"),
        filler,
      ].join("\n"),
    );
    expect(await list("different")).toEqual([expect.objectContaining({ title: "Middle" })]);
    fs.unlinkSync(file);
    expect(await list("different")).toEqual([]);
  });

  test("lists a relocated Desktop fork only in its active worktree, even without a project directory", async () => {
    vi.stubEnv("HOME", tempRoot);
    vi.stubEnv("XDG_CONFIG_HOME", tempRoot);
    vi.stubEnv("APPDATA", tempRoot);
    const desktop =
      process.platform === "darwin"
        ? path.join(tempRoot, "Library", "Application Support")
        : tempRoot;
    const recordDir = path.join(desktop, "Claude", "claude-code-sessions", "active", "org");
    const worktree = path.join(tempRoot, "worktree");
    const project = claudeProjectDirSync(cwd, { configDir });
    for (const dir of [recordDir, worktree, project]) mkdirSync(dir, { recursive: true });
    writeFileSync(
      path.join(configDir, ".claude.json"),
      JSON.stringify({
        oauthAccount: { accountUuid: "active", organizationUuid: "org" },
      }),
    );
    const parentId = "11111111-1111-4111-8111-111111111111";
    const forkId = "22222222-2222-4222-8222-222222222222";
    const parent = { sessionId: "local_parent", cliSessionId: parentId, cwd };
    const fork = {
      sessionId: "local_fork",
      startedFromEnvironmentId: "design",
      cliSessionId: forkId,
      cwd: worktree,
      worktreePath: worktree,
      forkedFromSessionId: parent.sessionId,
    };
    for (const row of [parent, fork]) {
      writeFileSync(path.join(recordDir, row.sessionId + ".json"), JSON.stringify(row));
    }
    const copied = JSON.stringify({
      type: "user",
      cwd,
      sessionId: parentId,
      message: { content: "Original prompt" },
    });
    const parentFile = path.join(project, parentId + ".jsonl");
    const forkFile = path.join(project, forkId + ".jsonl");
    writeFileSync(parentFile, copied);
    fs.utimesSync(parentFile, 1, 1);
    writeFileSync(forkFile, copied);
    const resolveBinary = vi.fn(async () => process.execPath);
    const client = new ClaudeAgentClient({ logger: pino({ level: "silent" }), resolveBinary });
    const list = (directory: string) =>
      client.listImportableSessions({ sharedClaude: true, cwd: directory, limit: 1, scanLimit: 1 });
    const expected = expect.objectContaining({
      providerHandleId: forkId,
      forkedFrom: parentId,
      cwd: worktree,
    });
    expect(await list(worktree)).toEqual([expected]);
    expect(await list(cwd)).toEqual([expect.objectContaining({ providerHandleId: parentId })]);
    await expect(client.validateClaudeSelection(forkId, worktree)).resolves.toBeDefined();
    await expect(client.validateClaudeSelection(forkId, cwd)).rejects.toThrow(/does not belong/);
    expect(resolveBinary).not.toHaveBeenCalled();

    // A newer copy left in the parent store must not displace the file Claude will resume.
    const activeProject = claudeProjectDirSync(worktree, { configDir });
    mkdirSync(activeProject, { recursive: true });
    const preferred = path.join(activeProject, forkId + ".jsonl");
    writeFileSync(
      preferred,
      copied + "\n" + JSON.stringify({ type: "custom-title", customTitle: "Active fork" }),
    );
    fs.utimesSync(preferred, 2, 2);
    expect((await list(worktree))[0]?.title).toBe("Active fork");
    const search = (query: string) =>
      client.listImportableSessions({ sharedClaude: true, cwd: worktree, query });
    expect(await search("design")).toEqual([]);
    writeFileSync(
      path.join(desktop, "Claude", "ccd-session-presets.json"),
      JSON.stringify({
        byAccount: {
          active: {
            presets: [
              {
                id: "design",
                name: "Design environment",
                target: { kind: "local", cwd: worktree },
              },
            ],
          },
        },
      }),
    );
    expect(await search("DESIGN")).toEqual([expected]);
    const profile = path.join(configDir, ".claude.json");
    const active = fs.readFileSync(profile);
    const switchProfile = () => {
      writeFileSync(
        profile,
        JSON.stringify({ oauthAccount: { accountUuid: "other", organizationUuid: "org" } }),
      );
      return true;
    };
    await expect(
      client.listImportableSessions({
        sharedClaude: true,
        cwd: worktree,
        includeSession: switchProfile,
      }),
    ).rejects.toThrow(/profile changed/);
    expect(await list(worktree)).toEqual([]);
    writeFileSync(profile, active);
    const all = await client.listImportableSessions({ sharedClaude: true });
    expect(all.filter((row) => row.providerHandleId === forkId)).toEqual([
      expect.objectContaining({ title: "Active fork", cwd: worktree }),
    ]);
    writeFileSync(
      path.join(recordDir, "local_fork.json"),
      JSON.stringify({ ...fork, isArchived: true }),
    );
    expect(await list(worktree)).toEqual([]);
    expect(fs.readFileSync(forkFile, "utf8")).toBe(copied);
  });

  test("prefers the CLI fork's own working directory over copied parent rows", async () => {
    vi.stubEnv("HOME", tempRoot);
    vi.stubEnv("XDG_CONFIG_HOME", tempRoot);
    vi.stubEnv("APPDATA", tempRoot);
    const project = claudeProjectDirSync(cwd, { configDir });
    mkdirSync(project, { recursive: true });
    const parentId = "11111111-1111-4111-8111-111111111111";
    const forkId = "22222222-2222-4222-8222-222222222222";
    writeFileSync(
      path.join(project, forkId + ".jsonl"),
      [
        { type: "user", sessionId: parentId, cwd: tempRoot, message: { content: "parent" } },
        { type: "user", sessionId: forkId, cwd, message: { content: "fork" } },
      ]
        .map((row) => JSON.stringify(row))
        .join("\n"),
    );
    const client = new ClaudeAgentClient({ logger: pino({ level: "silent" }) });
    const sessions = await client.listImportableSessions({ cwd, sharedClaude: true });
    expect(sessions).toEqual([expect.objectContaining({ providerHandleId: forkId, cwd })]);
    await expect(client.validateClaudeSelection(forkId, cwd)).resolves.toBeDefined();
    await expect(client.validateClaudeSelection(forkId, tempRoot)).rejects.toThrow(
      /does not belong/,
    );
  });

  test("uses the active Desktop profile and native fork ID without changing Desktop metadata", async () => {
    const root = path.join(tempRoot, "desktop");
    const dir = path.join(root, "claude-code-sessions");
    const primary = path.join(dir, "active", "org");
    const other = path.join(dir, "another", "org");
    const parentId = "11111111-1111-4111-8111-111111111111";
    const forkId = "22222222-2222-4222-8222-222222222222";
    const foreignId = "33333333-3333-4333-8333-333333333333";
    const archivedId = "44444444-4444-4444-8444-444444444444";
    for (const dest of [primary, other, configDir]) mkdirSync(dest, { recursive: true });
    const profile = path.join(configDir, ".claude.json");
    writeFileSync(
      profile,
      JSON.stringify({ oauthAccount: { accountUuid: "active", organizationUuid: "org" } }),
    );
    const preset = path.join(root, "ccd-session-presets.json");
    const content = JSON.stringify({
      byAccount: {
        active: { presets: [{ id: "local", name: "Design", target: { kind: "local", cwd } }] },
      },
    });
    writeFileSync(preset, content);
    const parent = { sessionId: "local_parent", cwd, cliSessionId: parentId };
    writeFileSync(path.join(primary, "local_parent.json"), JSON.stringify(parent));
    writeFileSync(
      path.join(primary, "local_empty.json"),
      JSON.stringify({ sessionId: "local_empty", cwd }),
    );
    writeFileSync(
      path.join(other, "local_copy.json"),
      JSON.stringify({ ...parent, isArchived: true }),
    );
    writeFileSync(
      path.join(other, "local_private.json"),
      JSON.stringify({ ...parent, cliSessionId: foreignId }),
    );
    writeFileSync(
      path.join(primary, "local_archived.json"),
      JSON.stringify({
        ...parent,
        cliSessionId: archivedId,
        isArchived: true,
        sessionId: "local_archived",
      }),
    );
    writeFileSync(
      path.join(primary, "local_fork.json"),
      JSON.stringify({
        sessionId: "local_fork",
        cwd,
        worktreePath: cwd,
        cliSessionId: forkId,
        forkedFromSessionId: parent.sessionId,
        startedFromEnvironmentId: "local",
      }),
    );
    const catalog = await readDesktopSessions(process.env, root);
    expect(catalog.lookup(parentId)?.record?.sessionId).toBe(parent.sessionId);
    expect(catalog.lookup(forkId)).toMatchObject({
      environmentName: "Design",
      forkedFrom: parentId,
      record: { cwd },
    });
    expect(catalog.lookup(foreignId)).toBeNull();
    expect(catalog.lookup(archivedId)).toBeNull();
    expect(catalog.lookup("../private")).toBeNull();
    expect(fs.readFileSync(preset, "utf8")).toEqual(content);
    writeFileSync(
      profile,
      JSON.stringify({ oauthAccount: { accountUuid: "another", organizationUuid: "org" } }),
    );
    const switched = await readDesktopSessions(process.env, root);
    expect(switched.scope).not.toEqual(catalog.scope);
    expect(switched.lookup(forkId)).toBeNull();
  });

  test.skipIf(process.platform === "win32")(
    "checks a Paseo-created Claude session before the first handoff",
    async () => {
      const sessionId = "00000000-0000-4000-8000-000000000321";
      const executable = path.join(tempRoot, "claude");
      writeFileSync(executable, "#!/bin/sh\necho '[]'\n", { mode: 0o755 });
      const logger = pino({ level: "silent" });
      const client = new ClaudeAgentClient({
        logger,
        resolveVersion: async () => "2.1.346",
        resolveBinary: async () => executable,
        queryFactory: replyFactory("Paseo reply", "a1", sessionId),
      });
      const registry = new AgentStorage(path.join(tempRoot, "agents"), logger);
      await registry.initialize();
      const manager = new AgentManager({ clients: { claude: client }, registry, logger });
      const agent = await manager.createAgent({ provider: "claude", cwd }, undefined, {
        workspaceId: "workspace",
      });
      try {
        const first = await Array.fromAsync(manager.streamAgent(agent.id, "first"));
        expect(first.at(-1)).toMatchObject({
          type: "turn_completed",
        });
        await vi.waitFor(async () =>
          expect((await registry.get(agent.id))?.persistence?.sessionId).toBe(sessionId),
        );
        const record = await registry.get(agent.id);
        expect(record?.persistence?.metadata?.claudeSessionScope).toBe(
          (await readDesktopSessions(process.env)).scope,
        );
        const file = path.join(path.dirname(transcriptPath()), sessionId + ".jsonl");
        mkdirSync(path.dirname(file), { recursive: true });
        writeFileSync(
          file,
          JSON.stringify({
            type: "assistant",
            uuid: "external",
            message: { stop_reason: "end_turn" },
          }),
        );
        await expect(
          Array.fromAsync(manager.streamAgent(agent.id, "stale", { clientMessageId: "blocked" })),
        ).rejects.toThrow(/Continue in Paseo/);
      } finally {
        await manager.closeAgent(agent.id);
      }
    },
  );

  test.skipIf(process.platform === "win32")(
    "restores Desktop session folders, model and effort without escalating tool permissions",
    async () => {
      vi.stubEnv("HOME", tempRoot);
      vi.stubEnv("XDG_CONFIG_HOME", tempRoot);
      const desktop = path.join(
        tempRoot,
        ...(process.platform === "darwin" ? ["Library", "Application Support"] : []),
        "Claude",
      );
      const recordDir = path.join(desktop, "claude-code-sessions", "active", "org");
      const project = claudeProjectDirSync(cwd, { configDir });
      const extra = path.join(tempRoot, "extra");
      const added = path.join(tempRoot, "added");
      for (const dir of [recordDir, project, extra, added]) mkdirSync(dir, { recursive: true });
      const sessionId = "99999999-1111-4111-8111-111111111111";
      const file = path.join(project, sessionId + ".jsonl");
      writeFileSync(
        file,
        [
          { type: "user", uuid: "q", cwd, sessionId, message: { role: "user", content: "hello" } },
          {
            type: "assistant",
            uuid: "a",
            parentUuid: "q",
            cwd,
            sessionId,
            message: { role: "assistant", content: "answer", stop_reason: "end_turn" },
          },
        ]
          .map((row) => JSON.stringify(row) + "\n")
          .join(""),
      );
      writeFileSync(
        path.join(configDir, ".claude.json"),
        JSON.stringify({
          oauthAccount: {
            accountUuid: "active",
            organizationUuid: "org",
            emailAddress: "local@example.invalid",
          },
        }),
      );
      const cli = path.join(tempRoot, "claude");
      writeFileSync(
        cli,
        '#!/bin/sh\nif [ "$1" = auth ]; then echo \'{"loggedIn":true,"orgId":"org","email":"local@example.invalid"}\'; else echo \'[]\'; fi\n',
        { mode: 0o755 },
      );
      const preset = {
        id: "desk",
        name: "Design",
        target: { kind: "local", cwd: tempRoot, additionalFolders: [tempRoot] },
        settings: { modelId: "claude-sonnet-4-6", effort: "high" },
      };
      writeFileSync(
        path.join(desktop, "ccd-session-presets.json"),
        JSON.stringify({ byAccount: { active: { presets: [preset] } } }),
      );
      const record = {
        sessionId: "local_test",
        cwd,
        originCwd: tempRoot,
        worktreePath: cwd,
        cliSessionId: sessionId,
        startedFromEnvironmentId: "desk",
        requestedAdditionalFolders: [{ path: extra }],
        permissionMode: "bypassPermissions",
        model: "claude-opus-4-6",
        sessionPermissionUpdates: [
          { type: "addDirectories", destination: "session", directories: [extra, added] },
        ],
      };
      const save = (row: unknown) =>
        writeFileSync(path.join(recordDir, "local_test.json"), JSON.stringify(row));
      save(record);
      const queryFactory = vi.fn(replyFactory("done", "next", sessionId));
      const provider = new ClaudeAgentClient({
        logger: pino({ level: "silent" }),
        resolveBinary: async () => cli,
        resolveVersion: async () => "2.1.346",
        queryFactory,
      });
      const config = { provider: "claude" as const, cwd, modeId: "auto" };
      const openConversation = () =>
        provider.importSession(
          { providerHandleId: sessionId, cwd, sharedClaude: true },
          { config, storedConfig: config },
        );
      const { session } = await openConversation();
      try {
        await collectSessionTurnEvents(session, "next");
        expect(queryFactory.mock.calls[0]?.[0].options).toMatchObject({
          cwd,
          resume: sessionId,
          additionalDirectories: [extra, added],
          permissionMode: "default",
          model: "claude-opus-4-6",
          effort: "high",
        });
        save({ ...record, model: "claude-sonnet-4-6" });
        await expect(session.startTurn("stale")).rejects.toThrow(/Continue in Paseo/);
        const restarted = await provider.resumeSession(session.describePersistence()!, config);
        try {
          await expect(restarted.listCommands?.()).rejects.toThrow(/Continue in Paseo/);
        } finally {
          await restarted.close();
        }
      } finally {
        await session.close();
      }
      save({
        ...record,
        sessionPermissionUpdates: [
          { type: "addRules", behavior: "deny", destination: "session", rules: [] },
        ],
      });
      const blocked = await openConversation();
      try {
        expect(blocked.timeline.length).toBeGreaterThan(0);
        await expect(blocked.session.listCommands?.()).rejects.toThrow(/read.only.*tool/i);
        await expect(blocked.session.startTurn("blocked")).rejects.toThrow(/read.only.*tool/i);
        expect(queryFactory).toHaveBeenCalledTimes(1);
      } finally {
        await blocked.session.close();
      }
    },
  );

  test("blocks idle writers and incomplete tool calls while excluding Paseo's own process", async () => {
    const openSession = { sessionId: SESSION_ID, cwd, pid: 45, status: "idle" };
    expect(() => assertClaudeAvailable([openSession], SESSION_ID, cwd, 46)).toThrow(
      /open in Claude/,
    );
    expect(() => assertClaudeAvailable([openSession], SESSION_ID, cwd, 45)).not.toThrow();
    expect(() => assertClaudeAvailable([{ cwd, pid: 43 }], SESSION_ID, cwd)).toThrow(
      /open in Claude/,
    );
    const file = transcriptPath();
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(
      file,
      JSON.stringify({ type: "assistant", uuid: "a", message: { stop_reason: "tool_use" } }),
    );
    await expect(readClaudeTail(file)).rejects.toThrow(/complete reply/);
  });

  test.each([false, true])(
    "settles canceled prompts (interrupted tool = %s) without accepting unfinished user messages",
    async (tool) => {
      const file = transcriptPath();
      mkdirSync(path.dirname(file), { recursive: true });
      const prompt = { type: "user", uuid: "local-id", rowSource: "local", promptId: "turn" };
      const text = tool
        ? "[Request interrupted by user for tool use]"
        : "[Request interrupted by user]";
      const marker = {
        type: "user",
        uuid: "marker",
        promptId: "turn",
        rowSource: "harness",
        interruptedByCancel: true,
        message: { content: [{ type: "text", text }] },
      };
      const entries: unknown[] = [prompt, { type: "attachment" }];
      if (tool)
        entries.push(
          { type: "assistant", uuid: "tool", message: { stop_reason: "tool_use" } },
          {
            type: "user",
            uuid: "result",
            promptId: "turn",
            message: { content: [{ type: "tool_result" }] },
          },
        );
      const write = (last: unknown) =>
        writeFileSync(file, [...entries, last].map((row) => JSON.stringify(row)).join("\n"));
      write(marker);
      await expect(readClaudeTail(file)).resolves.toMatchObject({
        tail: "marker",
        canceledUserMessageId: "local-id",
      });
      write({ ...marker, promptId: "another-turn" });
      await expect(readClaudeTail(file)).resolves.toMatchObject({ tail: "marker" });
      write({ ...prompt, message: marker.message });
      await expect(readClaudeTail(file)).rejects.toThrow(/complete reply/);
      write({ ...marker, message: { content: "unfinished" } });
      await expect(readClaudeTail(file)).rejects.toThrow(/complete reply/);
    },
  );

  test.skipIf(process.platform === "win32")(
    "requires a live in-process team to shut down before handoff",
    async () => {
      const sessionId = "00000000-0000-4000-8000-000000000321";
      const dir = path.join(configDir, "teams", "custom-name");
      mkdirSync(dir, { recursive: true });
      const executable = path.join(tempRoot, "claude");
      writeFileSync(executable, "#!/bin/sh\necho '[]'\n", { mode: 0o755 });
      const sharing = claudeSessionSharing(
        { CLAUDE_CONFIG_DIR: configDir },
        async () => executable,
      );
      const inspect = () => sharing.inspect({ cwd, sessionId, fresh: true });
      const lead = { agentType: "team-lead", backendType: "in-process" };
      const member = { agentType: "general-purpose", backendType: "in-process" };
      const roster = (leadSessionId: string, pid: number, members: (typeof lead)[]) =>
        writeFileSync(
          path.join(dir, "config.json"),
          JSON.stringify({ leadSessionId, leadProcess: { pid }, members }),
        );
      roster(sessionId, process.pid, [lead, member]);
      await expect(inspect()).rejects.toThrow(/in-process teammates/);
      roster(sessionId, process.pid, [lead]);
      await expect(inspect()).resolves.toMatchObject({ tail: undefined });
      roster(sessionId, 2147483647, [lead, member]);
      await expect(inspect()).resolves.toMatchObject({ tail: undefined });
      roster(sessionId.replace("321", "322"), process.pid, [lead, member]);
      await expect(inspect()).resolves.toMatchObject({ tail: undefined });
    },
  );

  test.skipIf(process.platform === "win32").each(["new turn", "rewritten prompt", "metadata"])(
    "rechecks a shared session after the ownership probe (%s)",
    async (change) => {
      const sessionId = "00000000-0000-4000-8000-000000000322";
      const dir = path.dirname(transcriptPath());
      mkdirSync(dir, { recursive: true });
      const file = path.join(dir, sessionId + ".jsonl");
      const turn = (n: number) =>
        [
          {
            type: "user",
            uuid: "u" + n,
            parentUuid: n === 1 ? null : "a1",
            message: { role: "user", content: "prompt " + n },
          },
          {
            type: "assistant",
            uuid: "a" + n,
            parentUuid: "u" + n,
            message: { role: "assistant", content: "answer " + n, stop_reason: "end_turn" },
          },
        ]
          .map((row) => JSON.stringify({ ...row, sessionId, cwd }) + "\n")
          .join("");
      const executable = path.join(tempRoot, "claude");
      writeFileSync(
        executable,
        `#!/bin/sh
if [ "$1" = agents ] && [ -f next-turn ]; then
  cat next-turn >> transcript
  rm next-turn
fi
echo '[]'
`,
        { mode: 0o755 },
      );
      writeFileSync(file, turn(1));
      fs.symlinkSync(file, path.join(cwd, "transcript"));
      const queryFactory = vi.fn(replyFactory("unexpected reply"));
      const client = new ClaudeAgentClient({
        logger: pino({ level: "silent" }),
        resolveBinary: async () => executable,
        resolveVersion: async () => "2.1.346",
        queryFactory,
      });
      const { scope } = await readDesktopSessions(process.env);
      const session = await client.resumeSession({
        provider: "claude",
        sessionId,
        metadata: { cwd, claudeSessionScope: scope },
      });
      try {
        if (change === "new turn") {
          writeFileSync(path.join(cwd, "next-turn"), turn(2));
        } else {
          const prefix = change === "metadata" ? turn(1) : turn(1).replace("prompt 1", "modified");
          writeFileSync(file, prefix + JSON.stringify({ type: "cost-state", sessionId }) + "\n");
        }
        if (change === "metadata") {
          await collectSessionTurnEvents(session, "go ahead");
          expect(queryFactory).toHaveBeenCalledTimes(1);
          expect(queryFactory.mock.calls[0]?.[0].options.extraArgs).toMatchObject({
            "replay-user-messages": null,
          });
          return;
        }
        await expect(session.startTurn("stale")).rejects.toThrow(/Continue in Paseo/);
        if (change === "new turn") expect(fs.readFileSync(file, "utf8")).toBe(turn(1) + turn(2));
        expect(queryFactory).not.toHaveBeenCalled();
      } finally {
        await session.close();
      }
    },
  );

  test("rejects a replacement transcript with the same last reply during replay", async () => {
    const file = transcriptPath();
    mkdirSync(path.dirname(file), { recursive: true });
    const transcript = (text: string) =>
      [
        { type: "user", uuid: "u", message: { content: text } },
        { type: "assistant", uuid: "a", message: { stop_reason: "end_turn" } },
      ]
        .map((row) => JSON.stringify(row))
        .join("\n");
    writeFileSync(file, transcript("before"));
    const snapshot = {
      file,
      ...(await readClaudeTail(file)),
      childRevision: await claudeChildRevision(file),
    };
    writeFileSync(file + ".tmp", transcript("edited"));
    fs.renameSync(file + ".tmp", file);
    await expect(verifyClaudeSnapshot(snapshot)).rejects.toThrow(/history changed/);
  });

  test("rejects a snapshot when only a child sidechain advances during replay", async () => {
    const file = transcriptPath();
    const children = path.join(path.dirname(file), SESSION_ID, "subagents");
    mkdirSync(children, { recursive: true });
    writeFileSync(
      file,
      JSON.stringify({ type: "assistant", uuid: "a", message: { stop_reason: "end_turn" } }),
    );
    const snapshot = {
      file,
      ...(await readClaudeTail(file)),
      childRevision: await claudeChildRevision(file),
    };
    await verifyClaudeSnapshot(snapshot);
    writeFileSync(
      path.join(children, "agent-child.jsonl"),
      JSON.stringify({ type: "user", uuid: "b", isSidechain: true }),
    );
    await expect(verifyClaudeSnapshot(snapshot)).rejects.toThrow(/history changed/);
  });

  test("resumes only the active conversation when an idle writer created a sibling turn", async () => {
    const file = transcriptPath();
    mkdirSync(path.dirname(file), { recursive: true });
    const rows = [
      { uuid: "a", parentUuid: null },
      { uuid: "b", parentUuid: "a" },
      { uuid: "b-reply", parentUuid: "b" },
      { uuid: "c", parentUuid: "a" },
      { uuid: "d", parentUuid: "c" },
    ];
    writeFileSync(
      file,
      rows
        .map((row) => JSON.stringify({ ...row, type: "user", message: { content: row.uuid } }))
        .join("\n"),
    );
    const active = await withClaudeReplayHistory(file, async (history) =>
      Array.fromAsync(history.parentEntries),
    );
    expect(active.map((entry) => entry.uuid)).toEqual(["a", "c", "d"]);
  });

  test("replays the chosen answer as readable text in a completed Claude question", async () => {
    const question =
      "We are choosing a rollout plan for a sample project with three possible launch environments and a tight review schedule. Which environment should receive the first rollout before we invite the rest of the team?";
    const questions = [
      {
        question,
        header: "Rollout",
        multiSelect: false,
        options: [
          { label: "Staging", description: "Run integration checks." },
          { label: "Preview", description: "Review the change." },
          { label: "Production", description: "Release to the team." },
        ],
      },
    ];
    const callId = "toolu_question";
    const transcript = [
      {
        type: "assistant",
        message: {
          content: [
            { type: "tool_use", id: callId, name: "AskUserQuestion", input: { questions } },
          ],
        },
      },
      {
        type: "user",
        message: {
          content: [
            {
              type: "tool_result",
              tool_use_id: callId,
              content: `Your questions have been answered: "${question}"="Preview". You can now continue with these answers in mind.`,
            },
          ],
        },
        toolUseResult: { questions, answers: { [question]: "Preview" } },
      },
    ];
    const file = transcriptPath();
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, transcript.map((record) => JSON.stringify(record)).join("\n"));

    const session = await resume();
    try {
      const timeline = [];
      for await (const event of session.streamHistory()) {
        if (event.type === "timeline") timeline.push(event.item);
      }
      expect(timeline).toContainEqual({
        type: "tool_call",
        name: "AskUserQuestion",
        callId,
        status: "completed",
        error: null,
        detail: { type: "plain_text", label: question, text: `${question}\nPreview` },
      });
    } finally {
      await session.close();
    }
  });

  test("resumes many records within a chunk-sized event-loop turn budget", async () => {
    const count = 3_072;
    const text = "🙂".repeat(128);
    const entries = Array.from({ length: count }, (_, index) =>
      JSON.stringify({ type: "assistant", message: { content: `${index}:${text}` } }),
    );
    entries.splice(count / 2, 0, JSON.stringify({ type: "system", subtype: "compact_boundary" }));
    mkdirSync(path.dirname(transcriptPath()), { recursive: true });
    writeFileSync(transcriptPath(), entries.join("\n"));

    let turns = 0;
    let ticker: NodeJS.Immediate;
    function tick() {
      turns++;
      const deadline = performance.now() + 2;
      while (performance.now() < deadline) {}
      ticker = setImmediate(tick);
    }
    ticker = setImmediate(tick);

    const session = await resume().finally(() => clearImmediate(ticker));

    try {
      const messages = [];
      for await (const event of session.streamHistory()) {
        if (event.type === "timeline" && event.item.type === "assistant_message") {
          messages.push(event.item.text);
        }
      }
      expect(messages).toEqual(Array.from({ length: count }, (_, index) => `${index}:${text}`));
      expect(turns).toBeLessThan(count);
    } finally {
      await session.close();
    }
  }, 30_000);

  test("yields during replay of a dense window with an expensive consumer", async () => {
    const file = transcriptPath();
    const count = 500;
    const record = JSON.stringify({ type: "assistant", message: { content: "saved reply" } });
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, (record + "\n").repeat(count));

    await withClaudeReplayHistory(file, async (history) => {
      let turns = 0;
      let ticker: NodeJS.Immediate | undefined;
      function tick() {
        turns++;
        ticker = setImmediate(tick);
      }

      let entries = 0;
      try {
        for await (const _entry of history.parentEntries) {
          // Start counting after the read so only yields within the window count.
          ticker ??= setImmediate(tick);
          const deadline = performance.now() + 1;
          while (performance.now() < deadline) {}
          entries++;
        }
      } finally {
        if (ticker) clearImmediate(ticker);
      }
      expect(entries).toBe(count);
      expect(turns).toBeGreaterThanOrEqual(20);
    });
  });

  test("serves unrelated health requests while resuming 32 MiB of ordered history", async () => {
    const startedAt = performance.now();
    mkdirSync(path.dirname(transcriptPath()), { recursive: true });
    const file = await open(transcriptPath(), "w");
    const text = "x".repeat(16 * 1024);
    let bytes = 0;
    let count = 0;
    try {
      while (bytes < 32 * 1024 * 1024) {
        const line =
          JSON.stringify({ type: "assistant", message: { content: `${count}:${text}` } }) + "\n";
        bytes += Buffer.byteLength(line);
        await file.write(line);
        count++;
      }
    } finally {
      await file.close();
    }
    const daemon = await createTestPaseoDaemon();
    let loading = true;
    let answeredDuringLoad = false;
    const health = fetch(`http://127.0.0.1:${daemon.port}/api/health`).then(async (response) => {
      expect(response.status).toBe(200);
      await response.text();
      answeredDuringLoad = loading;
      return undefined;
    });
    let session: AgentSession | undefined;
    try {
      const {
        result: { resumed: loadedSession, historyCount },
        blockingMs,
      } = await measureMainThreadWork("Claude history main-thread work", async () => {
        const resumed = await resume(replyFactory("live after large resume"));
        session = resumed;
        let index = 0;
        for await (const event of resumed.streamHistory()) {
          expect(event).toEqual({
            type: "timeline",
            provider: "claude",
            timestamp: undefined,
            item: { type: "assistant_message", text: `${index}:${text}` },
          });
          index++;
        }
        loading = false;
        await health;
        return { resumed, historyCount: index };
      });
      console.info(
        JSON.stringify({
          bytes,
          count,
          blockingMs,
          answeredDuringLoad,
          elapsedMs: performance.now() - startedAt,
        }),
      );
      expect(historyCount).toBe(count);
      expect(blockingMs).toBeLessThan(50);
      expect(answeredDuringLoad).toBe(true);
      const live = await collectSessionTurnEvents(loadedSession, "follow up");
      expect(
        live
          .filter((event) => event.type === "timeline" && event.item.type === "assistant_message")
          .map((event) => (event.type === "timeline" ? event.item : null)),
      ).toEqual([
        { type: "assistant_message", messageId: "live-reply", text: "live after large resume" },
      ]);
    } finally {
      await session?.close();
      await daemon.close();
    }
  }, 60_000);

  test.skipIf(process.platform === "win32").each([
    { target: "u2", reopen: false },
    { target: "u2", reopen: true },
    { target: "u1", reopen: false },
    { target: "u1", reopen: true },
  ])("continues a shared rewind to $target (reopen = $reopen)", async ({ target, reopen }) => {
    const sessionId = "00000000-0000-4000-8000-000000000101";
    const executable = path.join(tempRoot, "claude");
    writeFileSync(executable, "#!/bin/sh\necho '[]'\n", { mode: 0o755 });
    const launches: { sessionId?: string; resume?: string }[] = [];
    const client = new ClaudeAgentClient({
      logger: pino({ level: "silent" }),
      resolveVersion: async () => "2.1.346",
      resolveBinary: async () => executable,
      queryFactory(input) {
        launches.push({ sessionId: input.options.sessionId, resume: input.options.resume });
        return replyFactory("new reply")(input);
      },
    });
    const dir = path.dirname(transcriptPath());
    mkdirSync(dir, { recursive: true });
    const transcript = [1, 2]
      .flatMap((i) => [
        {
          type: "user",
          uuid: "u" + i,
          parentUuid: i === 1 ? null : "a1",
          sessionId,
          cwd,
          message: { role: "user", content: "prompt " + i },
        },
        {
          type: "assistant",
          uuid: "a" + i,
          parentUuid: "u" + i,
          sessionId,
          cwd,
          message: { role: "assistant", content: "reply " + i, stop_reason: "end_turn" },
        },
      ])
      .map((row) => JSON.stringify(row) + "\n")
      .join("");
    const original = path.join(dir, sessionId + ".jsonl");
    writeFileSync(original, transcript);
    const { scope } = await readDesktopSessions(process.env);
    let session = await client.resumeSession({
      provider: "claude",
      sessionId,
      metadata: { cwd, claudeSessionScope: scope },
    });
    try {
      await session.revertConversation!({ messageId: target });
      const handle = session.describePersistence()!;
      expect(handle.sessionId).not.toBe(sessionId);
      expect(handle.metadata?.claudeSessionScope).toBe(scope);
      if (reopen) {
        await session.close();
        session = await client.resumeSession(handle);
      }
      if (target === "u2") {
        const history = await Array.fromAsync(session.streamHistory());
        expect(history).toContainEqual(
          expect.objectContaining({
            type: "timeline",
            item: expect.objectContaining({ type: "user_message", messageId: "u1" }),
          }),
        );
      }
      const live = await collectSessionTurnEvents(session, "next prompt");
      expect(live.at(-1)?.type).toBe("turn_completed");
      expect(launches).toEqual([
        target === "u1" ? { sessionId: handle.sessionId } : { resume: handle.sessionId },
      ]);
      expect(fs.readFileSync(original, "utf8")).toBe(transcript);
      if (target === "u2") {
        // A later rewind still addresses the retained prompt by its Paseo ID.
        const persisted = await client.resumeSession(handle);
        try {
          await expect(persisted.revertConversation!({ messageId: "u1" })).resolves.toEqual({
            kind: "after",
            retainedMessageId: null,
          });
        } finally {
          await persisted.close();
        }
      }
    } finally {
      await session.close();
    }
  });

  test("rebinds ordered history before returning from rewind and accepts a live turn", async () => {
    const entries = [
      { type: "user", uuid: "u1", message: { content: "first" } },
      { type: "assistant", uuid: "a1", message: { content: "first reply" } },
      { type: "user", uuid: "u2", message: { content: "second" } },
      { type: "assistant", uuid: "a2", message: { content: "second reply" } },
    ];
    mkdirSync(path.dirname(transcriptPath()), { recursive: true });
    writeFileSync(transcriptPath(), entries.map((entry) => JSON.stringify(entry)).join("\n"));
    const forkId = "rebound-history";
    const forkFile = path.join(path.dirname(transcriptPath()), `${forkId}.jsonl`);
    writeFileSync(
      forkFile,
      entries
        .slice(0, 2)
        .map((entry) => JSON.stringify(entry))
        .join("\n"),
    );
    const forks: unknown[] = [];
    const late = {
      type: "assistant",
      uuid: "retired-reply",
      message: { content: "retired query" },
    };
    let pendingRead: ((value: unknown) => void) | undefined;
    let releaseRetirement!: () => void;
    const retirementGate = new Promise<void>((resolve) => {
      releaseRetirement = resolve;
    });
    let retirementStarted!: () => void;
    const retiring = new Promise<void>((resolve) => {
      retirementStarted = resolve;
    });
    let firstQuery = true;
    let retired = false;
    const queryFactory = (() => {
      if (!firstQuery) return replyFactory("live after rebind")({} as never);
      firstQuery = false;
      const messages = [
        { type: "assistant", uuid: "before-rebind", message: { content: "before rebind" } },
        { type: "result", subtype: "success", total_cost_usd: 0 },
      ];
      return {
        async next() {
          const value = messages.shift();
          if (value) return { done: false, value };
          if (retired) return { done: true, value: undefined };
          return new Promise((resolve) => {
            pendingRead = resolve;
          });
        },
        close() {
          retired = true;
          pendingRead?.({ done: false, value: late });
        },
        async return() {
          retirementStarted();
          await retirementGate;
          return { done: true, value: undefined };
        },
        async supportedCommands() {
          return [];
        },
        [Symbol.asyncIterator]() {
          return this;
        },
      };
    }) as ClaudeQueryFactory;
    const session = await resume(queryFactory, {
      async forkSession(sessionId, options) {
        forks.push({ sessionId, ...options });
        return { sessionId: forkId };
      },
    });
    try {
      const original = await Array.fromAsync(session.streamHistory());
      expect(original).toHaveLength(4);
      await collectSessionTurnEvents(session, "before rewind");
      const emitted: AgentStreamEvent[] = [];
      const subscription = session.subscribe((event) => emitted.push(event));
      let rewindDone = false;
      const rewind = (async () => {
        await session.revertConversation!({ messageId: "u2" });
        rewindDone = true;
      })();
      await retiring;
      let historyDone = false;
      const reading = (async () => {
        const history = await Array.fromAsync(session.streamHistory());
        historyDone = true;
        return history;
      })();
      const readingAgain = Array.fromAsync(session.streamHistory());
      await Promise.resolve();
      expect(rewindDone).toBe(false);
      expect(historyDone).toBe(false);
      releaseRetirement();
      await rewind;
      subscription();
      expect(retired).toBe(true);
      expect(
        emitted.filter(
          (event) => event.type === "timeline" && event.item.type === "assistant_message",
        ),
      ).toEqual([
        {
          type: "timeline",
          provider: "claude",
          item: {
            type: "assistant_message",
            text: `Claude switched to a new session: ${SESSION_ID} -> ${forkId}`,
          },
        },
      ]);
      expect(forks).toEqual([
        { sessionId: SESSION_ID, upToMessageId: "a1", transcriptPath: transcriptPath() },
      ]);
      expect(session.id).toBe(forkId);
      const [history, secondRead] = await Promise.all([reading, readingAgain]);
      expect(history).toEqual(original.slice(0, 2));
      expect(secondRead).toEqual([]);
      const live = await collectSessionTurnEvents(session, "continue the fork");
      expect(
        live
          .filter((event) => event.type === "timeline" && event.item.type === "assistant_message")
          .map((event) => (event.type === "timeline" ? event.item : null)),
      ).toEqual([
        { type: "assistant_message", messageId: "live-reply", text: "live after rebind" },
      ]);
    } finally {
      releaseRetirement();
      await session.close();
    }
  });

  test("reports a failed rewind without poisoning readiness when query retirement throws", async () => {
    mkdirSync(path.dirname(transcriptPath()), { recursive: true });
    writeFileSync(
      transcriptPath(),
      [
        { type: "user", uuid: "u1", message: { content: "first" } },
        { type: "assistant", uuid: "a1", message: { content: "reply" } },
        { type: "user", uuid: "u2", message: { content: "second" } },
      ]
        .map((entry) => JSON.stringify(entry))
        .join("\n"),
    );
    let firstQuery = true;
    let finishRead: ((value: unknown) => void) | undefined;
    const queryFactory = ((input) => {
      const query = replyFactory(
        firstQuery ? "before retirement" : "still available",
        firstQuery ? "before-retirement" : "live-reply",
      )(input);
      if (!firstQuery) return query;
      firstQuery = false;
      let reads = 0;
      return {
        ...query,
        async next() {
          if (++reads <= 2) return query.next();
          return new Promise((resolve) => {
            finishRead = resolve;
          });
        },
        close() {
          finishRead?.({ done: true, value: undefined });
          throw new Error("retirement failed");
        },
        [Symbol.asyncIterator]() {
          return this;
        },
      };
    }) as ClaudeQueryFactory;
    const session = await resume(queryFactory, {
      async forkSession() {
        return { sessionId: "failed-rebind" };
      },
    });
    try {
      await Array.fromAsync(session.streamHistory());
      await collectSessionTurnEvents(session, "before rewind");
      await expect(session.revertConversation!({ messageId: "u2" })).rejects.toThrow(
        "retirement failed",
      );
      expect(records).toContainEqual(
        expect.objectContaining({
          level: pino.levels.values.warn,
          msg: "Failed to rebind Claude session",
          sessionId: "failed-rebind",
          err: expect.objectContaining({ message: "retirement failed" }),
        }),
      );
      expect(session.id).toBe(SESSION_ID);
      const live = await collectSessionTurnEvents(session, "after failed rebind");
      expect(
        live
          .filter((event) => event.type === "timeline" && event.item.type === "assistant_message")
          .map((event) => (event.type === "timeline" ? event.item : null)),
      ).toEqual([{ type: "assistant_message", messageId: "live-reply", text: "still available" }]);
    } finally {
      await session.close();
    }
  });

  test.each(["file_path", "files"])(
    "replays %s without probing targets and preserves live existence checks",
    async (field) => {
      const existingPath = path.join(cwd, "existing.txt");
      const missingPath = path.join(cwd, "missing.txt");
      writeFileSync(existingPath, "existing");
      const targets = [existingPath, missingPath];
      const inputs = targets.map((target) => ({
        [field]: field === "files" ? [target] : target,
      }));
      const toolBlocks = inputs.map((input, index) => ({
        type: "tool_use",
        id: `change-${index}`,
        name: "FileChange",
        input,
      }));
      const resultBlocks = toolBlocks.map((block) => ({
        type: "tool_result",
        tool_use_id: block.id,
        content: "done",
      }));
      const transcript = [
        { type: "user", message: { content: "Change files" } },
        { type: "assistant", message: { content: toolBlocks } },
        { type: "user", message: { content: resultBlocks } },
        { type: "assistant", message: { content: "Finished" } },
      ];
      mkdirSync(path.dirname(transcriptPath()), { recursive: true });
      writeFileSync(transcriptPath(), transcript.map((entry) => JSON.stringify(entry)).join("\n"));

      // Observe the real filesystem calls; neither existing nor missing targets are mocked.
      const exists = vi.spyOn(fs, "existsSync");
      const liveMessages = [
        { type: "assistant", message: { content: toolBlocks } },
        { type: "user", message: { content: resultBlocks } },
        { type: "result", subtype: "success", total_cost_usd: 0 },
      ];
      const queryFactory = vi.fn();
      queryFactory.mockReturnValue({
        async next() {
          const value = liveMessages.shift();
          return value ? { done: false, value } : { done: true, value: undefined };
        },
        close() {},
        async return() {
          return { done: true, value: undefined };
        },
        async supportedCommands() {
          return [];
        },
        [Symbol.asyncIterator]() {
          return this;
        },
      });
      const session = await resume(queryFactory);
      try {
        const history: AgentStreamEvent[] = [];
        for await (const event of session.streamHistory()) history.push(event);
        expect(exists.mock.calls.filter(([target]) => targets.includes(String(target)))).toEqual(
          [],
        );
        const running = inputs.map((input, index) => ({
          type: "tool_call",
          callId: `change-${index}`,
          name: "FileChange",
          status: "running",
          error: null,
          detail: { type: "unknown", input, output: null },
        }));
        const completed = inputs.map((input, index) => ({
          type: "tool_call",
          callId: `change-${index}`,
          name: "FileChange",
          status: "completed",
          error: null,
          detail: {
            type: "unknown",
            input,
            output: {
              output: "done",
              files: [{ path: index === 0 ? "existing.txt" : "missing.txt", kind: "update" }],
            },
          },
        }));
        expect(history).toEqual(
          [
            { type: "user_message", text: "Change files" },
            ...running,
            ...completed,
            { type: "assistant_message", text: "Finished" },
          ].map((item) => ({ type: "timeline", provider: "claude", timestamp: undefined, item })),
        );

        exists.mockClear();
        const live = await collectSessionTurnEvents(session, "Change files again");
        expect(exists.mock.calls.filter(([target]) => targets.includes(String(target)))).toEqual([
          [existingPath],
          [missingPath],
        ]);
        const liveCompleted = live.flatMap((event) =>
          event.type === "timeline" &&
          event.item.type === "tool_call" &&
          event.item.status === "completed"
            ? [event.item]
            : [],
        );
        const missing = completed[1];
        expect(liveCompleted).toEqual([
          completed[0],
          {
            ...missing,
            detail: {
              ...missing.detail,
              output: { output: "done", files: [{ path: "missing.txt", kind: "add" }] },
            },
          },
        ]);
      } finally {
        await session.close();
      }
    },
  );

  test.each(["parent", "subagent"])(
    "replays %s Write and Edit calls without probing their targets",
    async (scope) => {
      const filePath = path.join(cwd, "unavailable", "file.txt");
      const content = ["Write", "Edit"].map((name) => ({
        type: "tool_use",
        id: name,
        name,
        input: { file_path: filePath },
      }));
      const entry = { type: "assistant", message: { content } };
      mkdirSync(path.dirname(transcriptPath()), { recursive: true });
      if (scope === "subagent") {
        const directory = path.join(path.dirname(transcriptPath()), SESSION_ID, "subagents");
        mkdirSync(directory, { recursive: true });
        writeFileSync(
          path.join(directory, "agent-child.meta.json"),
          JSON.stringify({ toolUseId: "task" }),
        );
        writeFileSync(
          path.join(directory, "agent-child.jsonl"),
          JSON.stringify({
            ...entry,
            isSidechain: true,
            agentId: "child",
          }),
        );
        writeFileSync(
          transcriptPath(),
          JSON.stringify({
            type: "assistant",
            message: {
              content: [
                {
                  type: "tool_use",
                  id: "task",
                  name: "Task",
                  input: { description: "Change files" },
                },
              ],
            },
          }),
        );
      } else {
        writeFileSync(transcriptPath(), JSON.stringify(entry));
      }

      const exists = vi.spyOn(fs, "existsSync");
      const session = await resume();
      try {
        const items = [];
        for await (const event of session.streamHistory()) {
          if (scope === "parent" && event.type === "timeline") items.push(event.item);
          if (event.type === "provider_subagent" && event.event.type === "timeline") {
            items.push(event.event.item);
          }
        }
        expect(exists.mock.calls.filter(([target]) => target === filePath)).toEqual([]);
        expect(items).toEqual([
          {
            type: "tool_call",
            callId: "Write",
            name: "Write",
            status: "running",
            error: null,
            detail: { type: "write", filePath },
          },
          {
            type: "tool_call",
            callId: "Edit",
            name: "Edit",
            status: "running",
            error: null,
            detail: { type: "edit", filePath },
          },
        ]);
      } finally {
        await session.close();
      }
    },
  );

  test("logs the resolved transcript path and returns empty history when the transcript does not exist", async () => {
    const session = await resume();
    try {
      expect(await Array.fromAsync(session.streamHistory())).toEqual([]);
    } finally {
      await session.close();
    }

    expect(records).toContainEqual(
      expect.objectContaining({
        level: pino.levels.values.info,
        msg: "No Claude transcript to load history from",
        sessionId: SESSION_ID,
        historyPath: transcriptPath(),
      }),
    );
  });

  test("skips a corrupt or truncated JSON line without failing transcript replay", async () => {
    mkdirSync(path.dirname(transcriptPath()), { recursive: true });
    writeFileSync(
      transcriptPath(),
      [
        JSON.stringify({ type: "user", uuid: "u1", message: { content: "before glitch" } }),
        '{"type":"assistant","message":{"content":"truncated',
        JSON.stringify({ type: "assistant", uuid: "a1", message: { content: "after glitch" } }),
      ].join("\n"),
    );

    const session = await resume();
    try {
      const history = await Array.fromAsync(session.streamHistory());
      expect(history).toEqual([
        {
          type: "timeline",
          provider: "claude",
          timestamp: undefined,
          item: { type: "user_message", text: "before glitch", messageId: "u1" },
        },
        {
          type: "timeline",
          provider: "claude",
          timestamp: undefined,
          item: { type: "assistant_message", text: "after glitch", messageId: "a1" },
        },
      ]);
    } finally {
      await session.close();
    }
  });

  test("rejects and logs a warning when the transcript cannot be read", async () => {
    // A directory at the transcript path exists but cannot be read as a file.
    mkdirSync(transcriptPath(), { recursive: true });

    await expect(resume()).rejects.toThrow(/EISDIR/);

    expect(records).toContainEqual(
      expect.objectContaining({
        level: pino.levels.values.warn,
        msg: "Failed to load Claude history from transcript",
        sessionId: SESSION_ID,
        historyPath: transcriptPath(),
        err: expect.objectContaining({ message: expect.stringContaining("EISDIR") }),
      }),
    );
  });

  test("leaves agent unregistered with no paseo.db row on unreadable transcript, then imports full history on retry", async () => {
    const database = openTestTimelineDatabase();
    const timeline = createStoredAgentTimeline(database);
    const client = new ClaudeAgentClient({
      logger: pino({ level: "info" }, { write: (line: string) => records.push(JSON.parse(line)) }),
      queryFactory: () => {
        throw new Error("history load must not start a query");
      },
      resolveBinary: async () => process.execPath,
      resolveVersion: async () => "2.1.220",
    });
    const manager = new AgentManager({
      clients: { claude: client },
      logger: pino({ level: "silent" }),
      timeline,
    });

    // Make the transcript path unreadable (directory -> EISDIR on all platforms).
    mkdirSync(transcriptPath(), { recursive: true });
    const agentId = "00000000-0000-4000-8000-000000000001";
    const handle = { provider: "claude" as const, sessionId: SESSION_ID };

    try {
      await expect(manager.resumeAgentFromPersistence(handle, { cwd }, agentId)).rejects.toThrow(
        /EISDIR/,
      );

      expect(manager.getAgent(agentId)).toBeNull();
      expect(await manager.hasStoredHistory(agentId)).toBe(false);
      expect(
        database.read((sql) =>
          sql.all("SELECT agent_id FROM timeline_scopes WHERE agent_id = ?", agentId),
        ),
      ).toEqual([]);

      // Restore a readable transcript and retry: full history must now import cleanly.
      rmSync(transcriptPath(), { recursive: true, force: true });
      writeFileSync(
        transcriptPath(),
        [
          JSON.stringify({ type: "user", uuid: "u1", message: { content: "hello" } }),
          JSON.stringify({ type: "assistant", uuid: "a1", message: { content: "world" } }),
        ].join("\n"),
      );

      await manager.resumeAgentFromPersistence(handle, { cwd }, agentId);
      expect(await manager.hasStoredHistory(agentId)).toBe(true);
      const items = await manager.getTimeline(agentId);
      expect(items).toEqual([
        { type: "user_message", text: "hello", messageId: "u1" },
        { type: "assistant_message", text: "world", messageId: "a1" },
      ]);
    } finally {
      await manager.closeAgent(agentId).catch(() => undefined);
    }
  });

  // chmod does not remove read access on Windows, or for root.
  test.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "propagates EACCES on unreadable transcript without latching empty history, then succeeds on retry",
    async () => {
      const database = openTestTimelineDatabase();
      const timeline = createStoredAgentTimeline(database);
      const client = new ClaudeAgentClient({
        logger: pino(
          { level: "info" },
          { write: (line: string) => records.push(JSON.parse(line)) },
        ),
        queryFactory: () => {
          throw new Error("history load must not start a query");
        },
        resolveBinary: async () => process.execPath,
        resolveVersion: async () => "2.1.220",
      });
      const manager = new AgentManager({
        clients: { claude: client },
        logger: pino({ level: "silent" }),
        timeline,
      });

      mkdirSync(path.dirname(transcriptPath()), { recursive: true });
      writeFileSync(
        transcriptPath(),
        [
          JSON.stringify({ type: "user", uuid: "u1", message: { content: "secret prompt" } }),
          JSON.stringify({ type: "assistant", uuid: "a1", message: { content: "secret reply" } }),
        ].join("\n"),
      );
      chmodSync(transcriptPath(), 0o000);

      const agentId = "00000000-0000-4000-8000-000000000002";
      const handle = { provider: "claude" as const, sessionId: SESSION_ID };

      try {
        await expect(manager.resumeAgentFromPersistence(handle, { cwd }, agentId)).rejects.toThrow(
          /EACCES/,
        );

        expect(manager.getAgent(agentId)).toBeNull();
        expect(await manager.hasStoredHistory(agentId)).toBe(false);

        chmodSync(transcriptPath(), 0o600);

        await manager.resumeAgentFromPersistence(handle, { cwd }, agentId);
        expect(await manager.hasStoredHistory(agentId)).toBe(true);
        const items = await manager.getTimeline(agentId);
        expect(items).toEqual([
          { type: "user_message", text: "secret prompt", messageId: "u1" },
          { type: "assistant_message", text: "secret reply", messageId: "a1" },
        ]);
      } finally {
        chmodSync(transcriptPath(), 0o600);
        await manager.closeAgent(agentId).catch(() => undefined);
      }
    },
  );

  test("rejects waiting readers and resets history readiness when rebind transcript load fails, then succeeds on retry", async () => {
    const entries = [
      { type: "user", uuid: "u1", message: { content: "first" } },
      { type: "assistant", uuid: "a1", message: { content: "first reply" } },
      { type: "user", uuid: "u2", message: { content: "second" } },
    ];
    mkdirSync(path.dirname(transcriptPath()), { recursive: true });
    writeFileSync(transcriptPath(), entries.map((entry) => JSON.stringify(entry)).join("\n"));

    const forkId = "retryable-fork";
    const forkFile = path.join(path.dirname(transcriptPath()), `${forkId}.jsonl`);
    // Make the forked transcript unreadable on the initial rebind read.
    mkdirSync(forkFile, { recursive: true });

    let releaseRetirement!: () => void;
    const retirementGate = new Promise<void>((resolve) => {
      releaseRetirement = resolve;
    });
    let retirementStarted!: () => void;
    const retiring = new Promise<void>((resolve) => {
      retirementStarted = resolve;
    });
    let pendingRead: ((value: unknown) => void) | undefined;
    let firstQuery = true;
    const queryFactory = ((input) => {
      if (!firstQuery) return replyFactory("live reply")(input);
      firstQuery = false;
      const messages = [
        { type: "assistant", uuid: "before-rebind", message: { content: "before rebind" } },
        { type: "result", subtype: "success", total_cost_usd: 0 },
      ];
      return {
        async next() {
          const value = messages.shift();
          if (value) return { done: false, value };
          return new Promise((resolve) => {
            pendingRead = resolve;
          });
        },
        close() {
          pendingRead?.({ done: true, value: undefined });
        },
        async return() {
          retirementStarted();
          await retirementGate;
          return { done: true, value: undefined };
        },
        async supportedCommands() {
          return [];
        },
        [Symbol.asyncIterator]() {
          return this;
        },
      };
    }) as ClaudeQueryFactory;

    const session = await resume(queryFactory, {
      async forkSession() {
        return { sessionId: forkId };
      },
    });
    try {
      await Array.fromAsync(session.streamHistory());
      await collectSessionTurnEvents(session, "before rewind");

      const rewind = session.revertConversation!({ messageId: "u2" });
      await retiring;
      // Attach a reader while rebind is in flight; it must receive the EISDIR error, not [].
      const waitingRead = Array.fromAsync(session.streamHistory());
      releaseRetirement();
      await rewind;
      await expect(waitingRead).rejects.toThrow(/EISDIR/);

      // A subsequent read while still unreadable also rejects (no empty latching).
      await expect(Array.fromAsync(session.streamHistory())).rejects.toThrow(/EISDIR/);

      // Restoring the transcript lets a retry on the same session load full forked history.
      rmSync(forkFile, { recursive: true, force: true });
      writeFileSync(
        forkFile,
        entries
          .slice(0, 2)
          .map((entry) => JSON.stringify(entry))
          .join("\n"),
      );

      const retried = await Array.fromAsync(session.streamHistory());
      expect(retried).toEqual([
        {
          type: "timeline",
          provider: "claude",
          timestamp: undefined,
          item: { type: "user_message", text: "first", messageId: "u1" },
        },
        {
          type: "timeline",
          provider: "claude",
          timestamp: undefined,
          item: { type: "assistant_message", text: "first reply", messageId: "a1" },
        },
      ]);
    } finally {
      releaseRetirement();
      await session.close();
    }
  });

  test("replays a message steered into a running turn as the user's message", async () => {
    const queued = (commandMode: string, prompt: unknown, sourceUuid?: string) => ({
      type: "attachment",
      uuid: `attachment-${commandMode}`,
      parentUuid: "a1",
      attachment: {
        type: "queued_command",
        commandMode,
        prompt,
        ...(sourceUuid ? { source_uuid: sourceUuid } : {}),
      },
    });
    const entries = [
      { type: "user", uuid: "u1", parentUuid: null, message: { content: "first" } },
      { type: "assistant", uuid: "a1", parentUuid: "u1", message: { content: "working" } },
      queued("prompt", [{ type: "text", text: "steered while working" }], "steered-1"),
      queued("task-notification", "<task-notification><task-id>t1</task-id></task-notification>"),
      { type: "assistant", uuid: "a2", parentUuid: "a1", message: { content: "answer" } },
    ];
    mkdirSync(path.dirname(transcriptPath()), { recursive: true });
    writeFileSync(transcriptPath(), entries.map((entry) => JSON.stringify(entry)).join("\n"));

    const session = await resume();
    try {
      const users = [];
      for await (const event of session.streamHistory()) {
        if (event.type === "timeline" && event.item.type === "user_message") users.push(event.item);
      }
      expect(users).toEqual([
        { type: "user_message", text: "first", messageId: "u1" },
        { type: "user_message", text: "steered while working", messageId: "steered-1" },
      ]);
    } finally {
      await session.close();
    }
  });

  test("loads readable history when the temporary directory is unavailable", async () => {
    const file = transcriptPath();
    const entry = { type: "assistant", message: { content: [{ type: "text", text: "saved" }] } };
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, JSON.stringify(entry));
    const unavailable = path.join(tempRoot, "unavailable-tmp");
    for (const variable of ["TMPDIR", "TEMP", "TMP"]) vi.stubEnv(variable, unavailable);
    await withClaudeReplayHistory(file, async (history) => {
      expect(await Array.fromAsync(history.parentEntries)).toEqual([entry]);
    });
  });

  test.each(["parent", "child", "workflow"])(
    "preserves indexed %s history when its transcript disappears between passes",
    async (target) => {
      const parent = transcriptPath();
      const sessionDirectory = parent.slice(0, -".jsonl".length);
      const child = path.join(sessionDirectory, "subagents", "agent-child.jsonl");
      const workflow = path.join(
        sessionDirectory,
        "subagents",
        "workflows",
        "wf_test",
        "agent-child.jsonl",
      );
      const parentEntry = {
        type: "assistant",
        message: { content: [{ type: "text", text: "parent" }] },
      };
      const childEntry = { ...parentEntry, isSidechain: true, agentId: "child" };
      mkdirSync(path.dirname(workflow), { recursive: true });
      writeFileSync(parent, JSON.stringify(parentEntry));
      writeFileSync(child, JSON.stringify(childEntry));
      writeFileSync(workflow, JSON.stringify(childEntry));
      await withClaudeReplayHistory(parent, async (history) => {
        rmSync({ parent, child, workflow }[target]);
        // Ownership facts and visible payloads are separate passes over the same source.
        for (let pass = 0; pass < 2; pass++) {
          expect(await Array.fromAsync(history.parentEntries)).toEqual([parentEntry]);
          expect(history.subagents).toHaveLength(1);
          expect(await Array.fromAsync(history.subagents[0]!.entries)).toEqual([childEntry]);
          expect(await Array.fromAsync(history.workflowEntriesByRunId.get("wf_test")!)).toEqual([
            childEntry,
          ]);
        }
      });
    },
  );

  test.each(["return", "throw"])(
    "replays oversized records and closes every source after callback %s",
    async (exit) => {
      const parent = transcriptPath();
      const directory = path.join(parent.slice(0, -".jsonl".length), "subagents");
      const child = path.join(directory, "agent-child.jsonl");
      const workflow = path.join(directory, "workflows", "wf_test", "agent-child.jsonl");
      const notification = {
        type: "system",
        subtype: "task_notification",
        task_id: "task-id",
        status: "completed",
      };
      const result = {
        type: "user",
        message: {
          content: [
            { type: "tool_result", tool_use_id: "tool-id", content: "é".repeat(600 * 1024) },
          ],
        },
      };
      const parentRecords = [notification, result, notification];
      const childRecords = parentRecords.map((entry) => ({
        ...entry,
        isSidechain: true,
        agentId: "child",
      }));
      mkdirSync(path.dirname(workflow), { recursive: true });
      writeFileSync(parent, parentRecords.map((entry) => JSON.stringify(entry)).join("\n"));
      writeFileSync(child, childRecords.map((entry) => JSON.stringify(entry)).join("\n"));
      writeFileSync(workflow, childRecords.map((entry) => JSON.stringify(entry)).join("\n"));

      const sources: AsyncIterable<unknown>[] = [];
      const failure = new Error("consumer failed");
      const replay = withClaudeReplayHistory(parent, async (history) => {
        const parentEntries = await Array.fromAsync(history.parentEntries);
        const firstId = expect.stringMatching(/^task_notification_.*_1$/);
        const secondId = expect.stringMatching(/^task_notification_.*_2$/);
        expect(parentEntries).toEqual([
          { ...notification, notificationId: firstId },
          result,
          { ...notification, notificationId: secondId },
        ]);
        const [first, , last] = parentEntries;
        const childEntries = history.subagents[0]!.entries;
        const workflowEntries = history.workflowEntriesByRunId.get("wf_test")!;
        sources.push(history.parentEntries, childEntries, workflowEntries);
        const expectedChildEntries = [
          { ...childRecords[0], notificationId: first!.notificationId },
          childRecords[1],
          { ...childRecords[2], notificationId: last!.notificationId },
        ];
        expect(await Array.fromAsync(childEntries)).toEqual(expectedChildEntries);
        expect(await Array.fromAsync(workflowEntries)).toEqual(expectedChildEntries);
        expect(await Array.fromAsync(history.parentEntries)).toEqual(parentEntries);
        if (exit === "throw") throw failure;
      });
      if (exit === "throw") await expect(replay).rejects.toBe(failure);
      else await replay;

      // Reading again probes whether replay released each descriptor when the callback ended.
      for (const source of sources) {
        await expect(source[Symbol.asyncIterator]().next()).rejects.toMatchObject({
          code: "EBADF",
        });
      }
    },
  );

  // chmod does not remove read access on Windows, or for root.
  test.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "rejects and logs a warning with the error when Claude's project folders cannot be listed",
    async () => {
      // The transcript is not under cwd's folder, so the lookup lists the other project folders.
      mkdirSync(path.join(configDir, "projects"), { recursive: true });
      chmodSync(path.join(configDir, "projects"), 0o000);

      try {
        await expect(resume()).rejects.toThrow(/EACCES/);
      } finally {
        chmodSync(path.join(configDir, "projects"), 0o755);
      }

      expect(records).toContainEqual(
        expect.objectContaining({
          level: pino.levels.values.warn,
          msg: "Failed to load Claude history from transcript",
          sessionId: SESSION_ID,
          err: expect.objectContaining({ message: expect.stringContaining("EACCES") }),
        }),
      );
    },
  );
});
