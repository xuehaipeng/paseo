import { useCallback, useEffect, useMemo, useState } from "react";
import { useFetchQuery } from "@/data/query";
import { PressHighlight } from "@/components/ui/press-highlight";
import { Text, View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import * as Clipboard from "expo-clipboard";
import { useTranslation } from "react-i18next";
import type { FetchRecentProviderSessionEntry } from "@getpaseo/client/internal/daemon-client";
import type { AgentSnapshotPayload } from "@getpaseo/protocol/messages";
import { useHostFeature } from "@/runtime/host-features";
import { useHostRuntimeClient, useHostRuntimeIsConnected } from "@/runtime/host-runtime";
import { useSessionStore } from "@/stores/session-store";
import { useAppVisible } from "@/hooks/use-app-visible";
import { useDebouncedValue } from "@/hooks/use-debounced-value";
import { navigateToAgent } from "@/utils/navigate-to-agent";
import { useTimeAgo } from "@/hooks/use-time-ago";
import { buildProviderCommand } from "@/utils/provider-command-templates";
import { AdaptiveModalSheet } from "@/components/adaptive-modal-sheet";
import { getSessionTitle } from "@/components/import-session-sheet-view-model";
import { Button } from "@/components/ui/button";

interface RecentProps {
  serverId: string;
  cwd?: string | null;
  hidden?: boolean;
  workspaceId?: string;
  onCreated?: (agent: AgentSnapshotPayload) => void;
}

function SessionRow({
  entry,
  disabled,
  onSelect,
}: {
  entry: FetchRecentProviderSessionEntry;
  disabled: boolean;
  onSelect: (entry: FetchRecentProviderSessionEntry) => void;
}) {
  const { t } = useTranslation();
  const time = useTimeAgo(new Date(entry.lastActivityAt));
  const handleSelect = useCallback(() => onSelect(entry), [entry, onSelect]);
  const location = entry.cwd.split(/[\\/]/).findLast(Boolean) ?? entry.cwd;
  const details = [
    location,
    entry.environmentName,
    entry.forkedFrom ? t("claudeSessions.fork", { id: entry.forkedFrom.slice(0, 8) }) : null,
    time,
  ].filter(Boolean);
  return (
    <PressHighlight
      accessibilityRole="button"
      testID={"claude-session-" + entry.providerHandleId}
      disabled={disabled}
      onPress={handleSelect}
      style={styles.session}
      highlightStyle={styles.pressed}
    >
      <Text style={styles.title} numberOfLines={1}>
        {getSessionTitle(entry)}
      </Text>
      <Text style={styles.detail} numberOfLines={1}>
        {details.join(" · ")}
      </Text>
    </PressHighlight>
  );
}

export function RecentClaudeSessions(props: RecentProps) {
  const supported = useHostFeature(props.serverId, "claudeSessionSharing");
  const connected = useHostRuntimeIsConnected(props.serverId);
  if (props.hidden || !supported || !connected || (props.workspaceId && !props.cwd)) return null;
  return (
    <RecentSessions
      key={JSON.stringify([props.serverId, props.workspaceId, props.cwd])}
      {...props}
    />
  );
}

function RecentSessions({ serverId, cwd, workspaceId, onCreated }: RecentProps) {
  const { t } = useTranslation();
  const client = useHostRuntimeClient(serverId);
  const visible = useAppVisible();
  const cache = useQueryClient();
  const [expanded, setExpanded] = useState(false);
  const [search, setSearch] = useState("");
  const [limit, setLimit] = useState(20);
  const query = useDebouncedValue(search, 250).trim();
  const count = expanded ? limit : 3;
  const listing = useFetchQuery({
    dataShape: "list",
    queryKey: ["claude-sessions", serverId, cwd, expanded ? query : "", count],
    enabled: Boolean(client) && visible,
    retry: false,
    staleTimeMs: 0,
    gcTime: 0,
    queryFn: async () => {
      if (!client) throw new Error(t("workspace.terminal.hostDisconnected"));
      const response = await client.fetchRecentProviderSessions({
        providers: ["claude"],
        sharedClaude: true,
        cwd: cwd ?? undefined,
        limit: count,
        query: expanded ? query : undefined,
      });
      if (response.providerErrors?.length) throw new Error(response.providerErrors[0].message);
      return response.entries;
    },
  });
  const open = useMutation({
    mutationFn: async (entry: FetchRecentProviderSessionEntry) => {
      if (!client) throw new Error(t("workspace.terminal.hostDisconnected"));
      return client.importAgent({
        sharedClaude: true,
        providerId: "claude",
        providerHandleId: entry.providerHandleId,
        cwd: entry.cwd,
        ...(workspaceId ? { workspaceId } : { newWorkspace: true }),
      });
    },
    onSuccess: (agent) => {
      void cache.invalidateQueries({ queryKey: ["claude-sessions", serverId] });
      setExpanded(false);
      // Another client can bind the session while this picker is open. Only
      // replace the draft when the daemon placed the agent in this workspace.
      if (onCreated && agent.workspaceId === workspaceId) {
        onCreated(agent);
        return;
      }
      navigateToAgent({ serverId, agentId: agent.id, workspaceId: agent.workspaceId, asTab: true });
    },
  });
  const { reset } = open;
  const { refetch } = listing;
  const showSearch = useCallback(() => {
    reset();
    setExpanded(true);
  }, [reset]);
  const closeSearch = useCallback(() => {
    setExpanded(false);
    setSearch("");
    setLimit(20);
  }, []);
  const header = useMemo(
    () => ({
      title: t("claudeSessions.recent"),
      search: {
        onChange: setSearch,
        placeholder: t("importSession.searchPlaceholder"),
        resetKey: expanded ? "open" : "closed",
      },
    }),
    [expanded, t],
  );
  const retry = useCallback(() => void refetch(), [refetch]);
  const more = useCallback(() => setLimit((previous) => previous + 20), []);
  const entries = listing.data ?? [];
  const error = open.error ?? listing.error;
  if (!expanded && !entries.length && !error) return null;
  const rows = (expanded ? entries : entries.slice(0, 2)).map((entry) => (
    <SessionRow
      key={entry.providerHandleId}
      entry={entry}
      disabled={open.isPending}
      onSelect={open.mutate}
    />
  ));
  const feedback = error ? (
    <Text selectable style={styles.error}>
      {error.message}
    </Text>
  ) : null;
  return (
    <View style={styles.container} testID="recent-claude-sessions">
      <View style={styles.bar}>
        <Text style={styles.detail}>{t("claudeSessions.recent")}</Text>
        <Button variant="ghost" size="sm" loading={open.isPending} onPress={showSearch}>
          {t("common.actions.search")}
        </Button>
      </View>
      {!expanded && (
        <>
          {rows}
          {feedback}
        </>
      )}
      <AdaptiveModalSheet
        visible={expanded}
        onClose={closeSearch}
        header={header}
        desktopMaxWidth={560}
        scrollable
        snapPoints={["70%", "92%"]}
      >
        {expanded && (
          <>
            {feedback}
            {listing.isFetching && (
              <Text style={styles.detail}>{t("importSession.status.loading")}</Text>
            )}
            {listing.error && (
              <Button variant="ghost" onPress={retry}>
                {t("common.actions.retry")}
              </Button>
            )}
            {listing.isSuccess && !entries.length && (
              <Text style={styles.detail}>{t("claudeSessions.empty")}</Text>
            )}
            {rows}
            {entries.length === limit && limit < 100 && (
              <Button variant="ghost" onPress={more}>
                {t("importSession.actions.loadMore")}
              </Button>
            )}
          </>
        )}
      </AdaptiveModalSheet>
    </View>
  );
}

export function ClaudeSessionActions({
  serverId,
  agentId,
  focused,
  fullscreen,
  archived,
}: {
  serverId: string;
  agentId?: string | null;
  focused: boolean;
  fullscreen: boolean;
  archived?: Date | null;
}) {
  const supported = useHostFeature(serverId, "claudeSessionSharing");
  const connected = useHostRuntimeIsConnected(serverId);
  const sessionId = useSessionStore((state) => {
    if (!agentId) return;
    const agent = state.sessions[serverId]?.agents.get(agentId);
    return agent?.provider === "claude" ? agent.persistence?.sessionId : undefined;
  });
  if (!agentId || !focused || fullscreen || archived || !supported || !connected || !sessionId)
    return null;
  return (
    <Transfer
      key={JSON.stringify([serverId, agentId, sessionId])}
      serverId={serverId}
      agentId={agentId}
      sessionId={sessionId}
    />
  );
}

function Transfer({
  serverId,
  agentId,
  sessionId,
}: {
  serverId: string;
  agentId: string;
  sessionId: string;
}) {
  const { t } = useTranslation();
  const client = useHostRuntimeClient(serverId);
  const visible = useAppVisible();
  const [expanded, setExpanded] = useState(false);
  const [released, setReleased] = useState(false);
  const [command, setCommand] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const transfer = useMutation({
    mutationFn: async (target: "desktop" | "terminal" | "paseo") => {
      if (!client) throw new Error(t("workspace.terminal.hostDisconnected"));
      const result = await client.transferClaudeSession(agentId, sessionId, target);
      setReleased(result.released);
      if (result.error) throw new Error(result.error);
      setCommand(null);
      setExpanded(false);
      if (target === "terminal") {
        const text = buildProviderCommand({ provider: "claude", id: "resume", sessionId });
        if (!text) throw new Error(t("workspace.tabs.toasts.resumeCommandUnavailable"));
        setCommand(text);
        await Clipboard.setStringAsync(text);
      }
    },
    onMutate: () => setError(null),
    onError: (cause) => setError(cause.message),
  });
  const toggle = useCallback(() => setExpanded((previous) => !previous), []);
  const { mutate } = transfer;
  const toPaseo = useCallback(() => mutate("paseo"), [mutate]);
  const toDesktop = useCallback(() => mutate("desktop"), [mutate]);
  const toTerminal = useCallback(() => mutate("terminal"), [mutate]);
  useEffect(() => {
    if (!client || !visible || transfer.isPending) return;
    let done = false;
    void client.transferClaudeSession(agentId, sessionId, "sync").then(
      (result) => {
        if (!done) {
          setReleased(result.released);
          if (result.error) setError(result.error);
        }
        return undefined;
      },
      (cause) => {
        if (!done) setError(String(cause));
      },
    );
    return () => {
      done = true;
    };
  }, [client, agentId, sessionId, visible, transfer.isPending]);
  return (
    <View style={styles.container} testID="claude-session-actions">
      <View style={styles.actions}>
        {!released && (
          <Button size="sm" variant="ghost" disabled={transfer.isPending} onPress={toggle}>
            {expanded ? t("common.actions.close") : "Claude Code …"}
          </Button>
        )}
        {(released || expanded || error) && (
          <Button size="sm" variant="ghost" loading={transfer.isPending} onPress={toPaseo}>
            {t("claudeSessions.paseo")}
          </Button>
        )}
        {!released && expanded && (
          <>
            <Button size="sm" variant="ghost" disabled={transfer.isPending} onPress={toDesktop}>
              {t("claudeSessions.desktop")}
            </Button>
            <Button size="sm" variant="ghost" disabled={transfer.isPending} onPress={toTerminal}>
              {t("claudeSessions.terminal")}
            </Button>
          </>
        )}
      </View>
      {released && command && (
        <Text style={styles.detail} selectable>
          {command}
        </Text>
      )}
      {error && (
        <Text style={styles.error} selectable>
          {error}
        </Text>
      )}
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  container: {
    width: "100%",
    maxWidth: 700,
    alignSelf: "center",
    paddingHorizontal: theme.spacing[3],
    flexShrink: 1,
  },
  bar: { flexDirection: "row", alignItems: "center", justifyContent: "space-between" },
  actions: {
    flexDirection: "row",
    alignItems: "center",
    flexWrap: "wrap",
    justifyContent: "flex-end",
  },
  session: {
    paddingVertical: theme.spacing[1.5],
    paddingHorizontal: theme.spacing[2],
    borderRadius: theme.borderRadius.md,
    gap: theme.spacing[0.5],
  },
  pressed: { backgroundColor: theme.colors.surfaceSelected },
  title: { color: theme.colors.foreground, fontSize: theme.fontSize.base },
  detail: { color: theme.colors.foregroundMuted, fontSize: theme.fontSize.sm },
  error: { color: theme.colors.palette.red[300], fontSize: theme.fontSize.sm },
}));
