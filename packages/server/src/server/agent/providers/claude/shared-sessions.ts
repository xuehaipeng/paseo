import { createHash } from "node:crypto";
import { constants, createReadStream, type Stats } from "node:fs";
import { readFile, readdir, stat, open } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import pLimit from "p-limit";
import { z } from "zod";
import { execCommand } from "../../../../utils/spawn.js";
import { createRealpathAwarePathMatcher } from "../../../../utils/path.js";
import { isClaudeInterruptPlaceholderText } from "./interrupt-placeholder.js";
import { claudeConfigDir, claudeTranscriptPath } from "./project-dir.js";

const uuid = z.string().regex(/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i);
const folder = z.object({ path: z.string() });
const directoryUpdate = z.object({
  type: z.enum(["addDirectories", "removeDirectories"]),
  destination: z.literal("session"),
  directories: z.array(z.string()),
});
const recordSchema = z.object({
  sessionId: z.string(),
  cliSessionId: uuid.nullish(),
  cwd: z.string(),
  isArchived: z.boolean().optional(),
  worktreePath: z.string().nullish(),
  originCwd: z.string().nullish(),
  startedFromEnvironmentId: z.string().nullish(),
  forkedFromSessionId: z.string().nullish(),
  requestedAdditionalFolders: z.array(folder).optional(),
  startAddedFolders: z.array(folder).optional(),
  startListedFolders: z.array(z.string()).optional(),
  sessionPermissionUpdates: z.array(z.unknown()).optional(),
  permissionMode: z.string().nullish(),
  model: z.string().nullish(),
  effort: z.enum(["low", "medium", "high", "xhigh", "max"]).nullish(),
});
type DesktopRecord = z.infer<typeof recordSchema>;
const presetSchema = z.object({
  id: z.string(),
  name: z.string(),
  target: z.object({
    kind: z.string(),
    cwd: z.string().optional(),
    additionalFolders: z.array(z.union([folder, z.string()])).optional(),
  }),
  settings: z
    .object({
      modelId: z.string().optional(),
      permissions: z.unknown().optional(),
      allowedTools: z.unknown().optional(),
      disallowedTools: z.unknown().optional(),
      effort: recordSchema.shape.effort,
      env: z.record(z.string(), z.string()).optional(),
      environmentVariables: z.record(z.string(), z.string()).optional(),
    })
    .optional(),
});
const profileSchema = z.object({
  oauthAccount: z
    .object({
      accountUuid: z.string(),
      organizationUuid: z.string(),
      emailAddress: z.string().optional(),
    })
    .optional(),
});
const messageSchema = z.object({
  type: z.string(),
  uuid: z.string().optional(),
  isSidechain: z.boolean().optional(),
  promptId: z.string().nullish(),
  rowSource: z.string().nullish(),
  interruptedByCancel: z.boolean().optional(),
  message: z
    .object({ stop_reason: z.string().nullish(), content: z.unknown().optional() })
    .optional(),
});

function missing(error: unknown) {
  return error instanceof Error && "code" in error && error.code === "ENOENT";
}

async function jsonFile(file: string): Promise<unknown> {
  try {
    return JSON.parse(await readFile(file, "utf8"));
  } catch (error) {
    if (missing(error)) return;
    throw new Error("Cannot read Claude session metadata.", { cause: error });
  }
}

async function children(dir: string) {
  try {
    return await readdir(dir, { withFileTypes: true });
  } catch (error) {
    if (missing(error)) return [];
    throw error;
  }
}

function desktopRoot() {
  if (process.platform === "darwin")
    return path.join(homedir(), "Library", "Application Support", "Claude");
  if (process.platform === "win32" && process.env.APPDATA)
    return path.join(process.env.APPDATA, "Claude");
  return path.join(process.env.XDG_CONFIG_HOME ?? path.join(homedir(), ".config"), "Claude");
}

interface CachedRecord {
  stamp: string;
  record: DesktopRecord;
}
const cache = new Map<string, CachedRecord>();
const readSlot = pLimit(8);

async function readRecord(file: string) {
  const info = await stat(file);
  const stamp = [info.ino, info.size, info.mtimeMs, info.ctimeMs].join(":");
  const cached = cache.get(file);
  if (cached?.stamp === stamp) return cached.record;
  const data = await jsonFile(file);
  const parsed = recordSchema.safeParse(data);
  if (!parsed.success) {
    // An unsupported Desktop record must never be rediscovered as a CLI-only session.
    const identity = z.object({ cliSessionId: uuid.nullish() }).safeParse(data);
    if (!identity.success)
      throw new Error("Claude Desktop session metadata is unavailable or incompatible.");
    return { sessionId: "", cwd: "", cliSessionId: identity.data.cliSessionId, isArchived: true };
  }
  if (cache.size >= 4096) cache.clear();
  cache.set(file, { stamp, record: parsed.data });
  return parsed.data;
}

function sessionPreferences(
  record: DesktopRecord | undefined,
  preset: z.infer<typeof presetSchema> | undefined,
) {
  if (!record) return;
  const model = record.model ?? preset?.settings?.modelId;
  const effort = record.effort ?? preset?.settings?.effort;
  return {
    // Keep plan mode, but never import an automatic tool approval from Desktop.
    modeId: record.permissionMode === "plan" ? "plan" : "default",
    ...(model ? { model } : {}),
    ...(effort ? { thinkingOptionId: effort } : {}),
  };
}

async function readClaudeProfile(env: NodeJS.ProcessEnv) {
  const configDir = claudeConfigDir(env);
  const profilePath = env.CLAUDE_CONFIG_DIR
    ? path.join(configDir, ".claude.json")
    : path.join(homedir(), ".claude.json");
  const raw = await jsonFile(profilePath);
  const profile = raw === undefined ? undefined : profileSchema.parse(raw).oauthAccount;
  const account = profile?.accountUuid;
  const org = profile?.organizationUuid;
  const scope = createHash("sha256")
    .update(JSON.stringify([configDir, account, org]))
    .digest("hex");
  return { scope, profile, account, org };
}

export async function readDesktopSessions(env: NodeJS.ProcessEnv, root = desktopRoot()) {
  const { scope, profile, account, org } = await readClaudeProfile(env);
  const dir = path.join(root, "claude-code-sessions");
  const records = new Map<string, DesktopRecord>();
  const forbidden = new Set<string>();
  const desktopIds = new Map<string, string>();
  const folders = await children(dir);
  for (const owner of folders) {
    if (!owner.isDirectory()) continue;
    const base = path.join(dir, owner.name);
    for (const group of await children(base)) {
      if (!group.isDirectory()) continue;
      const folderPath = path.join(base, group.name);
      const own = owner.name === account && group.name === org;
      const files = (await children(folderPath)).filter(
        (f) => f.isFile() && /^local_.*\.json$/.test(f.name),
      );
      await Promise.all(
        files.map((f) =>
          readSlot(async () => {
            const row = await readRecord(path.join(folderPath, f.name));
            if (!row.cliSessionId) return;
            if (!own) {
              forbidden.add(row.cliSessionId);
              return;
            }
            records.set(row.cliSessionId, row);
            desktopIds.set(row.sessionId, row.cliSessionId);
          }),
        ),
      );
    }
  }
  const presets = new Map<string, z.infer<typeof presetSchema>>();
  if (account && records.size) {
    // Desktop may replace the snapshot while it is being read. An unavailable
    // preset leaves its local history readable and cannot authorize a new turn.
    const data = await jsonFile(path.join(root, "ccd-session-presets.json")).catch(() => undefined);
    const parsed = z
      .object({ byAccount: z.record(z.string(), z.object({ presets: z.array(z.unknown()) })) })
      .safeParse(data);
    if (parsed.success)
      for (const item of parsed.data.byAccount[account]?.presets ?? []) {
        const preset = presetSchema.safeParse(item);
        if (preset.success) presets.set(preset.data.id, preset.data);
      }
  }
  function lookup(id: string) {
    if (!uuid.safeParse(id).success) return null;
    const record = records.get(id);
    if (record?.isArchived || (!record && forbidden.has(id))) return null;
    const presetId = record?.startedFromEnvironmentId;
    const preset = presetId ? presets.get(presetId) : undefined;
    if (preset && preset.target.kind !== "local") return null;
    if (record?.worktreePath && !createRealpathAwarePathMatcher(record.cwd)(record.worktreePath))
      return null;
    return {
      record,
      preset,
      environmentName: preset?.name,
      preferences: sessionPreferences(record, preset),
      forkedFrom: record?.forkedFromSessionId
        ? desktopIds.get(record.forkedFromSessionId)
        : undefined,
    };
  }
  function sessionIdsForDirectory(cwd: string) {
    const matches = createRealpathAwarePathMatcher(cwd);
    const directories = new Map<string, boolean>();
    const ids = new Set<string>();
    for (const [id, record] of records) {
      // A workspace may have hundreds of sessions sharing a single symlinked path.
      let same = directories.get(record.cwd);
      if (same === undefined) {
        same = matches(record.cwd);
        directories.set(record.cwd, same);
      }
      if (same && lookup(id)) ids.add(id);
    }
    return ids;
  }
  async function assertCurrentProfile() {
    if ((await readClaudeProfile(env)).scope !== scope) {
      throw new Error("The active Claude profile changed during discovery. Search again.");
    }
  }
  return { lookup, scope, profile, sessionIdsForDirectory, assertCurrentProfile };
}

type TailRow = z.infer<typeof messageSchema>;

function* transcriptTailRows(bytes: Buffer, truncated: boolean): Generator<TailRow, void> {
  const rows = bytes.toString("utf8").split("\n");
  for (let i = rows.length - 1; i >= (truncated ? 1 : 0); i--) {
    const line = rows[i];
    if (!line.trim()) continue;
    let raw: unknown;
    try {
      raw = JSON.parse(line);
    } catch {
      return;
    }
    const parsed = messageSchema.safeParse(raw);
    if (!parsed.success) return;
    const entry = parsed.data;
    if (!entry.isSidechain && (entry.type === "user" || entry.type === "assistant")) yield entry;
  }
}

function isCancellation(entry: TailRow) {
  if (!entry.interruptedByCancel || entry.rowSource !== "harness") return false;
  const content = entry.message?.content;
  const text =
    Array.isArray(content) && content.length === 1 && content[0]?.type === "text"
      ? content[0].text
      : content;
  return isClaudeInterruptPlaceholderText(text);
}

// Claude writes the marker after the SDK reports cancellation. Tool results can
// carry the same promptId, but only the local prompt has the UUID Paseo sent.
function canceledPrompt(rows: Iterable<TailRow>, promptId: string | null | undefined) {
  if (!promptId) return;
  for (const row of rows) {
    if (row.type === "user" && row.rowSource === "local")
      return row.promptId === promptId ? row.uuid : undefined;
  }
}

// The SDK can touch a transcript or append housekeeping rows during command
// discovery. Hash bytes already read by replay. Only re-read that prefix when
// the file revision changed but the final message UUID did not.
export function captureClaudePrefix() {
  const digest = createHash("sha256");
  let length = 0;
  return {
    observe(chunk: Buffer) {
      digest.update(chunk);
      length += chunk.length;
    },
    async matches(file: string) {
      if (!length) return false;
      const current = createHash("sha256");
      for await (const chunk of createReadStream(file, {
        end: length - 1,
        highWaterMark: 1024 * 1024,
      })) {
        current.update(chunk);
      }
      return digest.copy().digest().equals(current.digest());
    },
  };
}

function transcriptRevision(info: Stats) {
  return `${info.dev}:${info.ino}:${info.size}:${info.mtimeMs}:${info.ctimeMs}`;
}

// Read a bounded tail. A partial final line, pending tool call or an ambiguous
// tail must never be imported as a complete, immutable turn.
export async function readClaudeTail(file: string) {
  const fd = await open(file, "r");
  try {
    const before = await fd.stat();
    const bytes = Buffer.alloc(Math.min(before.size, 4 * 1024 * 1024));
    const start = before.size - bytes.length;
    const { bytesRead } = await fd.read(bytes, 0, bytes.length, start);
    // Stat the path, not just the open descriptor. Claude may have replaced the file.
    const parentRevision = transcriptRevision(before);
    if (bytesRead !== bytes.length || parentRevision !== transcriptRevision(await stat(file)))
      throw new Error("Claude is still saving this session. Retry when it finishes.");
    const rows = transcriptTailRows(bytes, start > 0);
    const entry = rows.next().value;
    if (entry?.uuid) {
      if (entry.type === "user" && isCancellation(entry))
        return {
          parentRevision,
          tail: entry.uuid,
          canceledUserMessageId: canceledPrompt(rows, entry.promptId),
        };
      if (
        entry.type === "assistant" &&
        ["end_turn", "stop_sequence", "max_tokens", "refusal"].includes(
          entry.message?.stop_reason ?? "",
        )
      )
        return { parentRevision, tail: entry.uuid };
    }
    throw new Error(
      "Claude has not saved a complete reply yet. Finish the turn in Claude and retry.",
    );
  } finally {
    await fd.close();
  }
}

// A SendMessage reply can change only a child file. Include the sidechains in
// snapshot checks so a concurrent append never becomes a permanently partial row.
export async function claudeChildRevision(file: string) {
  const pending = [path.join(path.dirname(file), path.basename(file, ".jsonl"), "subagents")];
  const files: string[] = [];
  while (pending.length) {
    const dir = pending.pop()!;
    for (const entry of await children(dir)) {
      const target = path.join(dir, entry.name);
      if (entry.isDirectory()) pending.push(target);
      else if (
        entry.isFile() &&
        (entry.name.endsWith(".jsonl") || entry.name.endsWith(".meta.json"))
      )
        files.push(target);
    }
  }
  const stamps = await Promise.all(
    files.sort().map((target) =>
      readSlot(async () => {
        const info = await stat(target);
        return [target, info.ino, info.size, info.mtimeMs, info.ctimeMs];
      }),
    ),
  );
  return hashChildRevision(stamps);
}

function hashChildRevision(stamps: (number | string)[][]) {
  return createHash("sha256").update(JSON.stringify(stamps)).digest("hex");
}

// A first-turn rewind reserves a new UUID. Until the CLI creates the file,
// only that explicit reservation can stand in for a completed transcript.
async function inspectTail(file: string, fresh = false) {
  try {
    return await readClaudeTail(file);
  } catch (error) {
    if (fresh && missing(error))
      return { parentRevision: undefined, tail: undefined, canceledUserMessageId: undefined };
    throw error;
  }
}

export async function verifyClaudeSnapshot(input: {
  file: string;
  parentRevision: string | undefined;
  tail: string | undefined;
  childRevision: string;
}) {
  const childRevision = await claudeChildRevision(input.file);
  const { tail, parentRevision } = await inspectTail(input.file, input.tail === undefined);
  if (
    tail !== input.tail ||
    parentRevision !== input.parentRevision ||
    childRevision !== input.childRevision
  )
    throw new Error("Claude history changed while opening. Try again.");
}

const openInClaude =
  "This conversation is open in Claude Code. Close it there before continuing in Paseo.";

// Desktop's bundled CLI 2.1.345 marks some idle processes as spare. Claude omits them
// from agents --json but still refuses --desktop --resume for their UUIDs.
const desktopProcess = z.object({
  pid: z.number(),
  sessionId: z.string(),
  entrypoint: z.literal("claude-desktop"),
});

function processExists(pid: number) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return !(error instanceof Error && "code" in error && error.code === "ESRCH");
  }
}

// Claude removes the team roster on shutdown. Child .meta.json files can
// survive a clean exit without a finished marker, so they cannot prove liveness.
const teamRoster = z.object({
  leadSessionId: z.string(),
  leadProcess: z.object({ pid: z.number().int().positive().max(2147483647) }),
  members: z.array(
    z.object({ agentType: z.string().optional(), backendType: z.string().optional() }),
  ),
});

async function hasLiveTeammates(file: string, id: string) {
  try {
    const fd = await open(
      file,
      constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | constants.O_NONBLOCK,
    );
    try {
      const info = await fd.stat();
      if (!info.isFile() || info.size > 1024 * 1024) return false;
      const text = await fd.readFile("utf8");
      if (!text.includes(id)) return false;
      const roster = teamRoster.safeParse(JSON.parse(text));
      return (
        roster.success &&
        roster.data.leadSessionId === id &&
        roster.data.members.some(
          (m) => m.backendType === "in-process" && m.agentType !== "team-lead",
        ) &&
        processExists(roster.data.leadProcess.pid)
      );
    } finally {
      await fd.close();
    }
  } catch {
    // Team directories can belong to unrelated sessions or vanish mid-probe.
    // The independent Claude and Desktop writer checks still apply.
    return false;
  }
}

async function assertTeamAvailable(env: NodeJS.ProcessEnv, id: string) {
  const dir = path.join(claudeConfigDir(env), "teams");
  const teams = (await children(dir)).filter((entry) => entry.isDirectory());
  const active = await Promise.all(
    teams.map(({ name }) =>
      readSlot(() => hasLiveTeammates(path.join(dir, name, "config.json"), id)),
    ),
  );
  if (active.some(Boolean))
    throw new Error(
      "Finish and shut down in-process teammates in Claude Code before switching apps. Resuming the lead cannot restore them.",
    );
}

async function holdsDesktopSession(file: string, pid: number, id: string) {
  if (!processExists(pid)) return false;
  try {
    const fd = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    try {
      const buffer = Buffer.alloc(64 * 1024);
      const { bytesRead } = await fd.read(buffer);
      const text = buffer.toString("utf8", 0, bytesRead);
      if (bytesRead < buffer.length && !text.includes(id)) return false;
      const row = desktopProcess.safeParse(JSON.parse(text));
      return row.success && row.data.pid === pid && row.data.sessionId === id;
    } finally {
      await fd.close();
    }
  } catch (error) {
    if (missing(error)) return false;
    // Parse errors may include private record contents.
  }
  throw new Error("Cannot verify Claude Desktop session ownership. Retry when Claude is idle.");
}

async function assertDesktopAvailable(env: NodeJS.ProcessEnv, id: string, ownPid?: number) {
  const dir = path.join(claudeConfigDir(env), "sessions");
  // The directory also holds credentials. Only numeric, regular process records are relevant.
  const records = (await children(dir)).filter(
    (f) => f.isFile() && /^[1-9]\d{0,8}\.json$/.test(f.name),
  );
  const owners = await Promise.all(
    records.map(({ name }) =>
      readSlot(async () => {
        const pid = Number.parseInt(name, 10);
        return pid !== ownPid && holdsDesktopSession(path.join(dir, name), pid, id);
      }),
    ),
  );
  if (owners.some(Boolean)) throw new Error(openInClaude);
}

export function assertClaudeAvailable(raw: unknown, id: string, cwd: string, ownPid?: number) {
  const entries = z
    .array(
      z.object({ sessionId: z.string().optional(), pid: z.number().optional(), cwd: z.string() }),
    )
    .parse(raw);
  const matches = createRealpathAwarePathMatcher(cwd);
  for (const entry of entries) {
    if (ownPid && entry.pid === ownPid) continue;
    if (entry.sessionId === id || (!entry.sessionId && matches(entry.cwd)))
      throw new Error(openInClaude);
  }
}

const rewindSchema = z.object({
  sessionId: uuid,
  fresh: z.boolean(),
  environmentId: uuid.optional(),
  promptIds: z.record(z.string(), z.string()),
});

export function sharedClaudeRewind(sessionId: string, data: unknown) {
  if (data === undefined) return;
  const rewind = rewindSchema.parse(data);
  if (rewind.sessionId === sessionId) return rewind;
}

interface InspectOptions {
  sessionId: string;
  cwd: string;
  scope?: string;
  ownPid?: number;
  allowReadOnly?: boolean;
  fresh?: boolean;
  environmentId?: string;
}
type LocalSession = NonNullable<
  ReturnType<Awaited<ReturnType<typeof readDesktopSessions>>["lookup"]>
>;
const readOnly = (reason: string) =>
  "Read-only history. " + reason + " Restore it on the host and choose Continue in Paseo.";

function initialDirectories({ record, preset }: LocalSession) {
  // A later preset edit cannot expand the folders recorded at launch.
  const initial =
    record?.requestedAdditionalFolders ??
    record?.startListedFolders ??
    record?.startAddedFolders ??
    preset?.target.additionalFolders ??
    [];
  const directories = new Set<string>();
  for (const item of [...initial, ...(record?.startAddedFolders ?? [])]) {
    directories.add(typeof item === "string" ? item : item.path);
  }
  return directories;
}

function sessionDirectories(entry: LocalSession) {
  const settings = entry.preset?.settings;
  if (settings?.permissions || settings?.allowedTools || settings?.disallowedTools) return null;
  const directories = initialDirectories(entry);
  for (const change of entry.record?.sessionPermissionUpdates ?? []) {
    const update = directoryUpdate.safeParse(change);
    if (!update.success) return null;
    for (const dir of update.data.directories) {
      if (update.data.type === "addDirectories") {
        directories.add(dir);
        continue;
      }
      const matches = createRealpathAwarePathMatcher(dir);
      for (const added of directories) if (matches(added)) directories.delete(added);
    }
  }
  return directories;
}

async function isDirectory(dir: string) {
  return path.isAbsolute(dir) && (await stat(dir).catch(() => null))?.isDirectory();
}

async function resolveEnvironment(cwd: string, entry: LocalSession, env: NodeJS.ProcessEnv) {
  const { record, preset } = entry;
  if (record?.startedFromEnvironmentId && !preset)
    return { problem: readOnly("The saved Claude Desktop environment is unavailable.") };
  if (
    preset?.target.cwd &&
    !createRealpathAwarePathMatcher(record?.originCwd ?? cwd)(preset.target.cwd)
  )
    return { problem: readOnly("The saved Claude Desktop environment uses a different project.") };
  const directories = sessionDirectories(entry);
  if (!directories)
    return { problem: readOnly("This Claude Desktop tool policy cannot be applied here.") };
  for (const directory of [cwd, ...directories]) {
    if (!(await isDirectory(directory)))
      return { problem: readOnly("A Claude environment folder is unavailable.") };
  }
  for (const vars of [preset?.settings?.env, preset?.settings?.environmentVariables]) {
    if (vars && Object.entries(vars).some(([name, value]) => env[name] !== value))
      return { problem: readOnly("A host variable differs from the saved Claude environment.") };
  }
  return { directories: [...directories] };
}
interface ClaudeSnapshot {
  tail?: string;
  parentRevision?: string;
  childRevision?: string;
  environmentRevision?: string;
}

export function matchesClaudeSnapshot(
  runtime: ClaudeSnapshot | undefined,
  snapshot: ClaudeSnapshot,
) {
  return (
    runtime !== undefined &&
    runtime.tail === snapshot.tail &&
    runtime.parentRevision === snapshot.parentRevision &&
    runtime.childRevision === snapshot.childRevision &&
    runtime.environmentRevision === snapshot.environmentRevision
  );
}

export function claudeSessionSharing(env: Record<string, string>, binary: () => Promise<string>) {
  async function run(args: string[], cwd: string): Promise<unknown> {
    const command = await binary();
    try {
      const { stdout } = await execCommand(command, args, {
        cwd,
        env,
        shell: false,
        timeout: 12000,
        maxBuffer: 4 * 1024 * 1024,
      });
      // JSON parser errors can echo account information from the command's output.
      // Keep all CLI diagnostics inside the host boundary.
      return JSON.parse(stdout);
    } catch {
      throw new Error(
        "Cannot verify Claude session ownership. Check the host’s Claude CLI and retry.",
      );
    }
  }
  async function checkDesktopAccount(
    profile: z.infer<typeof profileSchema>["oauthAccount"],
    probeDir: string,
  ) {
    const auth = z
      .object({
        loggedIn: z.boolean(),
        orgId: z.string().optional(),
        email: z.string().optional(),
      })
      .parse(await run(["auth", "status", "--json"], probeDir));
    if (
      !auth.loggedIn ||
      !profile?.emailAddress ||
      auth.orgId !== profile.organizationUuid ||
      auth.email !== profile.emailAddress
    )
      throw new Error(
        "Claude Desktop and the host CLI must use the same account and organization.",
      );
  }

  return {
    // Claude assigns the UUID on the first query. Pin the store and account
    // before launch without scanning Desktop records or spawning the CLI.
    async start() {
      const { scope } = await readClaudeProfile(env);
      return {
        scope,
        tail: undefined,
        childRevision: hashChildRevision([]),
        additionalDirectories: [],
      };
    },
    async inspect({
      sessionId,
      cwd,
      scope,
      ownPid,
      fresh,
      environmentId,
      allowReadOnly,
    }: InspectOptions) {
      const catalog = await readDesktopSessions(env);
      const native = catalog.lookup(sessionId);
      // A local SDK fork has no Desktop record yet. Keep validating its
      // source environment until Desktop supplies one for the fork.
      const inherited = native && !native.record && environmentId;
      const entry = inherited ? catalog.lookup(inherited) : native;
      if (inherited && !entry?.record)
        throw new Error("The original Claude Desktop environment is unavailable.");
      if (!entry || (scope && scope !== catalog.scope))
        throw new Error("Claude account or environment changed. Reopen the original profile.");
      const { record } = entry;
      if (record && !createRealpathAwarePathMatcher(cwd)(record.cwd))
        throw new Error("Claude's working directory changed. Reopen the original worktree.");
      const environment = await resolveEnvironment(cwd, entry, env);
      if (environment.problem && !allowReadOnly) throw new Error(environment.problem);
      // A missing worktree cannot be used as the working directory for read-only
      // account and process probes. Never launch a conversation in the fallback.
      const probeDir = environment.problem ? claudeConfigDir(env) : cwd;
      if (record) await checkDesktopAccount(catalog.profile, probeDir);
      // The previous writer can finish and exit while the CLI is listing processes.
      // Inspect the transcript only once that probe has returned.
      await assertTeamAvailable(env, sessionId);
      assertClaudeAvailable(await run(["agents", "--json"], probeDir), sessionId, cwd, ownPid);
      await assertDesktopAvailable(env, sessionId, ownPid);
      await catalog.assertCurrentProfile();
      const file = await claudeTranscriptPath({ cwd, sessionId, configDir: claudeConfigDir(env) });
      const childRevision = await claudeChildRevision(file);
      const boundary = await inspectTail(file, fresh);
      return {
        scope: catalog.scope,
        environmentId: record?.cliSessionId ?? undefined,
        ...boundary,
        file,
        childRevision,
        preferences: entry.preferences,
        environmentRevision: record
          ? createHash("sha256")
              .update(
                JSON.stringify([
                  record.startedFromEnvironmentId,
                  entry.preferences,
                  environment.directories,
                ]),
              )
              .digest("hex")
          : undefined,
        additionalDirectories: environment.directories ?? [],
        readOnlyReason: environment.problem,
      };
    },
    async openDesktop(sessionId: string, cwd: string) {
      // --desktop rejects redirected stdio. Isolate the short-lived PTY in a
      // child so a native ConPTY spawn failure cannot take down the daemon.
      const source = import.meta.url.endsWith(".ts");
      const launcher = new URL(
        source ? "./desktop-launcher.ts" : "./desktop-launcher.js",
        import.meta.url,
      );
      try {
        const args = source ? ["--import", import.meta.resolve("tsx")] : [];
        args.push(fileURLToPath(launcher), await binary(), uuid.parse(sessionId));
        await execCommand(process.execPath, args, {
          cwd,
          envMode: "internal",
          env: { ...env, ELECTRON_RUN_AS_NODE: "1" },
          timeout: 12000,
          killSignal: "SIGKILL",
          shell: false,
        });
      } catch {
        throw new Error(
          "Cannot open Claude Desktop. Check the host’s desktop and subscription sign-in, or return to Paseo.",
        );
      }
    },
  };
}
export type ClaudeSessionSharing = ReturnType<typeof claudeSessionSharing>;
