import path from "node:path";
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { connectDaemonClient } from "../support/helpers/daemon-client-loader";
import { expect, test } from "../support/fixtures";
import { gotoAppShell, openSettings } from "../support/helpers/app";
import { getServerId } from "../support/helpers/server-id";
import { openSettingsHost } from "../support/helpers/settings";
import { installDaemonWebSocketGate } from "../support/helpers/daemon-websocket-gate";
import {
  attachImageFromMenu,
  expectAttachmentPill,
  composerLocator,
  expectComposerVisible,
  submitMessageWithButton,
} from "../support/helpers/composer";
import { openAgentRoute, seedMockAgentWorkspace } from "../support/helpers/mock-agent";

const suggestion = "Start the Phase 1 spike.";
function select(id: string, category: string, values: string[]) {
  return {
    id,
    name: id,
    category,
    type: "select",
    currentValue: values[0],
    options: values.map((value) => ({ name: value, value })),
  };
}

test.use({
  e2eDaemonConfig: {
    version: 1,
    agents: {
      promptSuggestions: true,
      providers: {
        grok: {
          extends: "acp",
          label: "Grok",
          command: [
            process.execPath,
            path.resolve("../server/src/server/agent/providers/test-utils/fake-acp-agent.mjs"),
            JSON.stringify({
              options: [
                select("model", "model", ["default", "claude-opus-5-5"]),
                select("thought", "thought_level", ["low", "medium"]),
                select("fast", "other", ["false", "true"]),
              ],
              permission: "approve",
              reply: JSON.stringify({ suggestion }),
            }),
          ],
        },
      },
    },
  },
});

const diagram = {
  name: "diagram.png",
  mimeType: "image/png",
  buffer: Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
    "base64",
  ),
};
const generate = "agent.prompt_suggestion.generate.request";
const report = "agent.prompt_suggestion.report.request";
const generated = "agent.prompt_suggestion.generate.response";
const buttonId = "accept-prompt-suggestion";

test("the host switch explains tool access before enabling suggestions", async ({
  page,
}, testInfo) => {
  const workspace = await seedMockAgentWorkspace({
    repoPrefix: "prompt-settings",
    title: "Settings",
  });
  try {
    await workspace.client.patchDaemonConfig({ promptSuggestions: false });
    await gotoAppShell(page);
    await openSettings(page);
    await openSettingsHost(page, getServerId());
    const toggle = page.getByRole("switch", { name: "Suggest the next prompt" });
    await expect(toggle).toHaveAttribute("aria-checked", "false");
    await expect(
      page.getByText(/Grok receives conversation excerpts.*without asking for approval/),
    ).toBeVisible();
    await toggle.scrollIntoViewIfNeeded();
    await page.screenshot({ path: testInfo.outputPath("settings.png") });
    await toggle.click();
    await expect(toggle).toHaveAttribute("aria-checked", "true");
    expect((await workspace.client.getDaemonConfig()).config.promptSuggestions).toBe(true);
  } finally {
    await workspace.client.patchDaemonConfig({ promptSuggestions: true });
    await workspace.cleanup();
  }
});

test("accepting a suggestion edits the draft and recall preserves the hint", async ({
  page,
}, testInfo) => {
  const gate = await installDaemonWebSocketGate(page);
  const workspace = await seedMockAgentWorkspace({
    repoPrefix: "prompt-suggestion",
    title: "Phase 1",
  });
  try {
    await openAgentRoute(page, workspace);
    await expectComposerVisible(page);
    const input = composerLocator(page);
    const accept = page.getByTestId(buttonId);
    const prompt = "Post the assessment first, then start the Phase 1 spike.";
    await submitMessageWithButton(page, prompt);
    await expect(accept).toBeVisible({ timeout: 20000 });
    await expect(input).toHaveAttribute("placeholder", suggestion);
    const request = gate.getClientRequests(generate)[0];
    if (!request || !("turnId" in request) || typeof request.turnId !== "string")
      throw new Error("Expected a completed turn in the suggestion request");
    const other = await connectDaemonClient<DaemonClient>({ clientIdPrefix: "suggestion-reader" });
    try {
      const start = Date.now();
      expect(await other.suggestPrompt(workspace.agentId, request.turnId)).toBe(suggestion);
      await other.reportPromptSuggestion("shown", Date.now() - start);
      await other.reportPromptSuggestion("dismissed");
    } finally {
      await other.close();
    }
    await page.mouse.move(0, 0);
    await input.click();
    await page.screenshot({ path: testInfo.outputPath("desktop.png") });
    await expect(input).toHaveValue("");
    await input.press("ArrowUp");
    await expect(input).toHaveValue(prompt);
    await expect(accept).toBeHidden();
    await input.press("ArrowDown");
    await expect(input).toHaveValue("");
    await expect(accept).toBeVisible();
    await input.press("Shift+Tab");
    await expect(input).toHaveValue("");
    await expect(accept).toBeVisible();
    await input.click();
    await input.press("Tab");
    await expect(input).toBeFocused();
    await expect(input).toHaveValue(suggestion);
    await expect(accept).toBeHidden();
    await input.press("End");
    await input.pressSequentially(" Add tests.");
    await expect(input).toHaveValue(suggestion + " Add tests.");
    await expect.poll(() => gate.getClientRequestCount(report)).toBe(2);
    expect(gate.getClientRequestCount(generate)).toBe(1);
    expect(gate.getClientRequests(report)).toMatchObject([
      { event: "shown" },
      { event: "accepted" },
    ]);
  } finally {
    await workspace.cleanup();
  }
});

test("typing, Escape and disabling suggestions discard the current result", async ({ page }) => {
  const gate = await installDaemonWebSocketGate(page);
  const workspace = await seedMockAgentWorkspace({
    repoPrefix: "prompt-dismiss",
    title: "Dismiss",
  });
  try {
    await openAgentRoute(page, workspace);
    await expectComposerVisible(page);
    const input = composerLocator(page);
    const accept = page.getByTestId(buttonId);
    gate.holdNextServerMessage(generated);
    await submitMessageWithButton(page, "Post the assessment.");
    await gate.waitForHeldServerMessage(generated);
    await input.fill("I changed my mind.");
    await input.fill("");
    gate.releaseHeldServerMessage(generated);
    await submitMessageWithButton(page, "Give me the next step.");
    await expect(accept).toBeVisible();
    await input.press("Escape");
    await expect(accept).toBeHidden();
    await expect(input).toHaveValue("");
    await submitMessageWithButton(page, "Reconsider.");
    await expect(accept).toBeVisible();
    await input.fill("My own draft");
    await expect(accept).toBeHidden();
    await input.fill("");
    await expect.poll(() => gate.getClientRequestCount(report)).toBe(4);
    expect(gate.getClientRequests(report)).toMatchObject([
      { event: "shown" },
      { event: "dismissed" },
      { event: "shown" },
      { event: "dismissed" },
    ]);
    await submitMessageWithButton(page, "Ready?");
    await expect(accept).toBeVisible();
    await workspace.client.patchDaemonConfig({ promptSuggestions: false });
    await expect(accept).toBeHidden();
    await submitMessageWithButton(page, "Done.");
    await gate.waitForAgentStreamEvent("turn_completed", 5);
    await expect(page.getByTestId("assistant-message")).toHaveCount(5);
    expect(gate.getClientRequestCount(generate)).toBe(4);
  } finally {
    await workspace.client.patchDaemonConfig({ promptSuggestions: true });
    await workspace.cleanup();
  }
});

test("a turn that finishes with a draft sends no suggestion request", async ({ page }) => {
  const gate = await installDaemonWebSocketGate(page);
  const workspace = await seedMockAgentWorkspace({ repoPrefix: "prompt-draft", title: "Draft" });
  try {
    await openAgentRoute(page, workspace);
    await expectComposerVisible(page);
    const input = composerLocator(page);
    await input.fill("Still writing");
    await workspace.client.sendAgentMessage(workspace.agentId, "Post the assessment.");
    await gate.waitForAgentStreamEvent("turn_completed");
    await expect(input).toHaveValue("Still writing");
    await expect(page.getByTestId(buttonId)).toBeHidden();
    expect(gate.getClientRequestCount(generate)).toBe(0);
  } finally {
    await workspace.cleanup();
  }
});

test("an attachment change invalidates the pending response", async ({ page }) => {
  const gate = await installDaemonWebSocketGate(page);
  const workspace = await seedMockAgentWorkspace({
    repoPrefix: "prompt-stale",
    title: "Attachment",
  });
  try {
    await openAgentRoute(page, workspace);
    await expectComposerVisible(page);
    gate.holdNextServerMessage(generated);
    await submitMessageWithButton(page, "Post the assessment.");
    await gate.waitForHeldServerMessage(generated);
    await attachImageFromMenu(page, diagram);
    await expectAttachmentPill(page, "composer-image-attachment-pill");
    gate.releaseHeldServerMessage(generated);
    await composerLocator(page).click();
    await expect(page.getByTestId(buttonId)).toBeHidden();
    await expect(composerLocator(page)).toHaveValue("");
    expect(gate.getClientRequestCount(report)).toBe(0);
  } finally {
    await workspace.cleanup();
  }
});

test.describe("touch composer", () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true });
  test("tapping accept keeps the existing attachment and waits for Send", async ({
    page,
  }, testInfo) => {
    const workspace = await seedMockAgentWorkspace({
      repoPrefix: "prompt-touch",
      title: "Phase 1",
    });
    try {
      await openAgentRoute(page, workspace);
      await expectComposerVisible(page);
      await attachImageFromMenu(page, diagram);
      await expectAttachmentPill(page, "composer-image-attachment-pill");
      await workspace.client.sendAgentMessage(workspace.agentId, "Post the assessment.");
      const input = composerLocator(page);
      const accept = page.getByTestId(buttonId);
      await expect(accept).toBeVisible();
      await page.screenshot({ path: testInfo.outputPath("touch.png") });
      await input.tap();
      await expect(input).toHaveValue("");
      await accept.tap();
      await expect(input).toHaveValue(suggestion);
      await expectAttachmentPill(page, "composer-image-attachment-pill");
      await expect(page.getByTestId("assistant-message")).toHaveCount(1);
    } finally {
      await workspace.cleanup();
    }
  });
});
