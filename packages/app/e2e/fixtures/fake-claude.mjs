#!/usr/bin/env node
import readline from "node:readline";

// The picker checks for an existing owner. Opening the composer then starts
// the SDK for command discovery, even when the user never sends a prompt.
if (process.argv[2] === "agents") {
  console.log("[]");
} else if (process.argv[2] === "--version") {
  console.log("2.1.346");
} else if (process.argv.includes("stream-json")) {
  const lines = readline.createInterface({ input: process.stdin });
  for await (const line of lines) {
    const message = JSON.parse(line);
    if (message.type !== "control_request") continue;
    const response =
      message.request.subtype === "initialize"
        ? {
            commands: [],
            agents: [],
            models: [],
            account: {},
            output_style: "default",
            available_output_styles: ["default"],
          }
        : {};
    console.log(
      JSON.stringify({
        type: "control_response",
        response: { subtype: "success", request_id: message.request_id, response },
      }),
    );
  }
} else {
  process.exitCode = 1;
}
