import { useLayoutEffect, useRef, useState } from "react";
import type { ComposerAttachment } from "@/attachments/types";
import { useAppActivelyVisible } from "@/hooks/use-app-visible";
import { useDaemonConfig } from "@/hooks/use-daemon-config";
import { useStableEvent } from "@/hooks/use-stable-event";
import { useOverlayRegistration } from "@/keyboard";
import { useOverlayLayer } from "@/lib/overlay-root";
import { useHostFeature } from "@/runtime/host-features";
import { useHostRuntimeClient } from "@/runtime/host-runtime";
import type { ComposerRecall } from "./recall";
import type { ComposerTextSource } from "./text-source";

export interface SuggestionSource {
  serverId: string;
  agentId: string;
  busy: boolean;
  textSource: ComposerTextSource;
  recall: ComposerRecall;
  getDraftRevision(): number;
}

interface SuggestionInput {
  source?: SuggestionSource;
  focused: boolean;
  covered: boolean;
  fullscreen: boolean;
  attachments: readonly ComposerAttachment[];
  readText(): string;
  insert(text: string): void;
}

interface Suggestion {
  text: string;
  accept(): void;
  dismiss(): void;
}

export function usePromptSuggestion(input: SuggestionInput) {
  const { source, attachments } = input;
  const { serverId, agentId, textSource, recall } = source ?? {};
  const readText = useStableEvent(input.readText);
  const supported = useHostFeature(serverId, "promptSuggestions");
  const client = useHostRuntimeClient(serverId ?? "");
  const foreground = useAppActivelyVisible();
  const { config } = useDaemonConfig(supported && serverId ? serverId : null);
  const enabled =
    !!source && !input.covered && foreground && supported && config?.promptSuggestions === true;
  const [visible, setVisible] = useState<Suggestion | null>(null);
  const canInsert = useStableEvent(
    () => enabled && !source?.busy && !readText() && !textSource?.getSnapshot(),
  );
  const readRevision = useStableEvent(() => source?.getDraftRevision());
  const insert = useStableEvent(input.insert);
  const lastTurn = useRef<{ client: typeof client; agentId: string; turnId: string } | null>(null);

  // Subscribe only for the lifetime of the active composer. A new
  // draft, attachment set or session retires the callback even if the RPC is shared.
  useLayoutEffect(() => {
    if (!enabled || !client || !agentId || !textSource || !recall) return;
    let current: Suggestion | null = null;
    let request = 0;
    const clear = () => {
      request++;
      current = null;
      setVisible(null);
    };
    const report = (event: "shown" | "accepted" | "dismissed", displayMs?: number) => {
      void client.reportPromptSuggestion(event, displayMs).catch(() => {});
    };
    const requestSuggestion = async (turnId: string) => {
      const last = lastTurn.current;
      if (last?.client === client && last.agentId === agentId && last.turnId === turnId) return;
      clear();
      lastTurn.current = { client, agentId, turnId };
      if (textSource.getSnapshot() || readText()) return;
      const revision = readRevision();
      const token = request;
      const start = Date.now();
      const text = await client.suggestPrompt(agentId, turnId).catch(() => null);
      if (!text || token !== request || revision !== readRevision() || !canInsert()) return;
      const suggestion: Suggestion = {
        text,
        accept() {
          if (current !== suggestion || !canInsert()) return;
          clear();
          insert(text);
          report("accepted");
        },
        dismiss() {
          if (current !== suggestion) return;
          clear();
          report("dismissed");
        },
      };
      current = suggestion;
      setVisible(suggestion);
      report("shown", Math.max(0, Date.now() - start));
    };
    const unsubscribeText = textSource.subscribe(() => {
      const text = textSource.getSnapshot();
      if (!current) {
        request++;
      } else if (recall.isShowing(text)) {
        setVisible(null);
      } else if (text) {
        current.dismiss();
      } else {
        setVisible(current);
      }
    });
    const unsubscribeStream = client.on("agent_stream", ({ payload }) => {
      if (payload.agentId !== agentId) return;
      const { event } = payload;
      if (event.type === "turn_completed" && event.turnId && !event.nextTurnPending) {
        void requestSuggestion(event.turnId);
      } else if (
        event.type === "turn_started" ||
        event.type === "turn_completed" ||
        event.type === "turn_failed" ||
        event.type === "turn_canceled" ||
        (event.type === "timeline" &&
          (event.item.type === "user_message" || event.item.type === "provider_switch"))
      ) {
        clear();
      }
    });
    const unsubscribeRewind = client.on("agent.timeline.rewind", ({ payload }) => {
      if (payload.agentId === agentId) clear();
    });
    const unsubscribeReplacement = client.on("agent.timeline.replacement", ({ payload }) => {
      if (payload.agentId === agentId) clear();
    });
    return () => {
      unsubscribeText();
      unsubscribeStream();
      unsubscribeRewind();
      unsubscribeReplacement();
      clear();
    };
  }, [
    enabled,
    client,
    agentId,
    attachments,
    textSource,
    recall,
    readRevision,
    canInsert,
    insert,
    readText,
  ]);

  const suggestion = enabled && !source?.busy ? visible : null;
  // Escape dismisses the hint before it exits the fullscreen editor.
  const layer = useOverlayLayer(input.fullscreen ? "modal" : "floating");
  useOverlayRegistration({
    active: input.focused && suggestion !== null,
    keys: ["Tab", "Escape"],
    layer: input.fullscreen ? layer + 1 : layer,
    manageFocus: false,
    onKeyDown(event) {
      if (
        !suggestion ||
        event.shiftKey ||
        event.altKey ||
        event.ctrlKey ||
        event.metaKey ||
        event.isComposing ||
        (event.key !== "Tab" && event.key !== "Escape")
      )
        return false;
      event.preventDefault();
      if (event.key === "Tab") suggestion.accept();
      else suggestion.dismiss();
      return true;
    },
  });
  return suggestion;
}
