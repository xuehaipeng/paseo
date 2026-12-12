import * as pty from "node-pty";
import { createExternalProcessEnv } from "../../../paseo-env.js";
import { resolveTerminalSpawnCommand } from "../../../../terminal/terminal.js";

const [, , binary, sessionId] = process.argv;
const env = createExternalProcessEnv(process.env);
const { command, args } = await resolveTerminalSpawnCommand(
  binary,
  ["--desktop", "--resume", sessionId],
  { env },
);
const terminal = pty.spawn(command, args, { cwd: process.cwd(), env });

// Drain without forwarding Claude output or providing any input to prompts.
terminal.onData(() => {});
terminal.onExit(({ exitCode, signal }) => {
  process.exitCode = signal ? 1 : exitCode;
});
