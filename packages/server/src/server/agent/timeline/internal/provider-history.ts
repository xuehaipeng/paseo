import type { ProjectedTimelineRow } from "../../timeline-projection.js";
import type { TimelineEntry, TimelinePrompt } from "./backend.js";

export type ProviderHistoryPlan =
  | { kind: "unchanged" }
  | { kind: "append"; entries: TimelineEntry[] }
  | { kind: "diverged"; reason: string };

interface Prompt {
  id: string | undefined;
  text: string;
}

interface ProviderPrompt extends Prompt {
  start: number;
  clientMessageId?: string;
}

/**
 * Sync only whole new turns. The provider's prompts must start with Paseo's acknowledged prompts
 * in order, with matching IDs and text. Live output and replay may represent the same turn
 * differently, so neither decides whether an existing turn matches.
 */
export function planProviderHistory(input: {
  rows: readonly ProjectedTimelineRow[];
  prompts: readonly TimelinePrompt[];
  provider: readonly TimelineEntry[];
  activeSegmentStartSeq?: number;
  claudeChild?: boolean;
}): ProviderHistoryPlan {
  const segmentStart = input.activeSegmentStartSeq ?? 0;
  const segmentRows =
    segmentStart > 0 ? input.rows.filter((row) => row.seqStart > segmentStart) : input.rows;
  const segmentPrompts =
    segmentStart > 0
      ? input.prompts.filter((prompt) => prompt.seqStart > segmentStart)
      : input.prompts;
  const owned = ownedPrompts(segmentRows, segmentPrompts, input.claudeChild);
  const provider = providerPrompts(input.provider, input.claudeChild);
  // Claude's live task_started carries the prompt but no transcript UUID,
  // both on launch and on SendMessage resumes. Match only at the same position
  // in this child's history. Never replace an ID that Paseo already knows.
  if (input.claudeChild) {
    for (const [index, prompt] of owned.prompts.entries()) {
      const replayed = provider[index];
      if (!prompt.id && replayed?.text === prompt.text) prompt.id = replayed.id;
    }
  }
  if ([...owned.prompts, ...provider].some((prompt) => prompt.id === undefined)) {
    return { kind: "diverged", reason: "A prompt has no provider id" };
  }
  if (owned.prompts.length > provider.length) {
    return { kind: "diverged", reason: "The provider history is missing turns Paseo shows" };
  }
  // Adjacent prompts from one bundled batch share a provider ID across distinct `clientMessageId`s.
  if (
    provider.some(
      (prompt, index) =>
        index > 0 &&
        prompt.id === provider[index - 1].id &&
        prompt.clientMessageId === provider[index - 1].clientMessageId,
    )
  ) {
    return { kind: "diverged", reason: "The provider history has two prompts with one id" };
  }
  if (owned.prompts.some((prompt, index) => !samePrompt(prompt, provider[index]))) {
    return { kind: "diverged", reason: "The provider history has different prompts" };
  }

  const next = provider[owned.prompts.length];
  if (!next) return { kind: "unchanged" };
  if (owned.trailingUndeliveredPrompt) {
    return { kind: "diverged", reason: "A prompt the provider did not receive is last" };
  }
  return { kind: "append", entries: input.provider.slice(next.start) };
}

// A peer can wake a session or resume a child without a human prompt.
// Only standalone deliveries start turns. Queued cards belong to the current one.
function peerTurn(item: TimelineEntry["item"], claudeChild?: boolean): Prompt | null {
  if (
    item.type !== "tool_call" ||
    item.name !== "agent_message" ||
    item.detail.type !== "plain_text" ||
    !item.detail.text
  )
    return null;
  if (!claudeChild && item.callId.startsWith("claude-session-peer:"))
    return { id: item.callId, text: item.detail.text };
  if (
    !claudeChild ||
    !item.callId.startsWith("claude-peer-turn:") ||
    typeof item.metadata?.senderTaskId !== "string"
  )
    return null;
  return { id: JSON.stringify([item.callId, item.metadata.senderTaskId]), text: item.detail.text };
}

function ownedPrompts(
  rows: readonly ProjectedTimelineRow[],
  prompts: readonly TimelinePrompt[],
  claudeChild?: boolean,
): { prompts: Prompt[]; trailingUndeliveredPrompt: boolean } {
  const promptsBySeq = new Map(prompts.map((prompt) => [prompt.seqStart, prompt]));
  const acknowledged: Prompt[] = [];
  let trailingUndeliveredPrompt = false;
  for (const row of rows) {
    if (row.item.type !== "user_message") {
      const peer = peerTurn(row.item, claudeChild);
      if (peer) acknowledged.push(peer);
      continue;
    }
    const prompt = promptsBySeq.get(row.seqStart);
    if (!prompt) continue;
    // A failed preflight leaves a visible attempt but cannot have advanced
    // provider history. An unacknowledged send can still be in flight.
    if (row.rejected && !prompt.providerMessageId) continue;
    trailingUndeliveredPrompt = prompt.submitted && !prompt.providerMessageId;
    if (!trailingUndeliveredPrompt) {
      acknowledged.push({
        id: prompt.providerMessageId ?? prompt.messageId,
        text: row.providerPromptText ?? row.item.text,
      });
    }
  }
  return { prompts: acknowledged, trailingUndeliveredPrompt };
}

function providerPrompts(
  entries: readonly TimelineEntry[],
  claudeChild?: boolean,
): ProviderPrompt[] {
  const prompts: ProviderPrompt[] = [];
  entries.forEach((entry, start) => {
    const { item } = entry;
    if (item.type !== "user_message") {
      const peer = peerTurn(item, claudeChild);
      if (peer) prompts.push({ ...peer, start });
      return;
    }
    const prompt: ProviderPrompt = {
      id: entry.providerMessageId ?? item.messageId,
      text: item.text,
      start,
      clientMessageId: item.clientMessageId,
    };
    const previous = prompts.at(-1);
    // Some providers replay a prompt twice. Reusing an ID for different text (or a second
    // bundled row with its own clientMessageId) is kept distinct so validation can judge it.
    if (
      previous &&
      prompt.id !== undefined &&
      prompt.clientMessageId === previous.clientMessageId &&
      samePrompt(prompt, previous)
    ) {
      return;
    }
    prompts.push(prompt);
  });
  return prompts;
}

function samePrompt(a: Prompt, b: Prompt): boolean {
  return a.id === b.id && a.text === b.text;
}
