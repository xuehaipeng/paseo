---
title: Claude Code
description: Run Claude Code in Paseo using your existing Claude plan.
nav: Claude Code
order: 24
category: Providers
---

# Claude Code

Paseo runs Claude Code through the official `claude` CLI and the Claude Agent SDK. It uses your local installation and existing Claude account.

## Getting started

Claude Code is built into Paseo and enabled by default.

1. Install the [Claude Code CLI](https://code.claude.com/docs/en/setup#install-claude-code) on your daemon host.
2. Run `claude` in a terminal and sign in.
3. In Paseo, choose **Claude** when you start an agent.

If `claude` is outside your daemon PATH, use a [command override](/docs/custom-providers#custom-binary).

If your Claude login expires, sign in again in the Claude Code CLI and start a new session in Paseo. Running sessions keep the authentication they started with, so signing in again does not update an active session.

## Continue a local conversation

In **New workspace**, choose a recent Claude Code conversation or search for one. A new agent tab in an existing workspace shows sessions for that directory. Choose the host where you ran Claude Code. A paired phone uses the same host and needs write access to continue a conversation.

Search by title, project folder name, saved environment name or session ID. Search also checks the first 160 characters of the first and last prompts. You can find older conversations beyond the recent list. For a conversation without a title, the picker shows a short excerpt from the first prompt.

For a fork, open the workspace for the fork’s own worktree. Claude Desktop can keep the transcript in the original project directory. Paseo finds it there using the session ID. Leave the transcript in place.

Paseo also checks conversations you start here. If you continue one in Claude before switching back, choose **Continue in Paseo** to review the new turns before sending again. Paseo keeps a rejected attempt in the timeline and never resends it automatically.

Finish the turn and close the session in Claude Code before sending from Paseo. An idle Claude window can still hold an older copy of the conversation. If Paseo reports an open writer or an incomplete reply, finish the work in Claude and try again.

Open **Claude Code …** above the composer to switch apps. Resolve pending approvals and let child tasks finish first. Send or withdraw queued messages, including any paused by **Stop**. Check delegated agents too, even if the agent that started them has closed.

- **Continue in Claude Desktop** asks the host to open the session in Claude Desktop’s Code tab. Use a subscription sign-in on the host with the same account and organization in both apps.
- **Continue in terminal** copies a resume command. Run it in the original directory on the host.
- **Continue in Paseo** checks for new turns and returns control to Paseo. Use this if Desktop could not open. The handoff survives a daemon restart.

Before switching apps, ask the lead to finish and shut down its in-process teammates. [Claude Code cannot restore them on resume](https://code.claude.com/docs/en/agent-teams#limitations). Start new teammates in Claude Code if you need them again.

When Claude resumes a subagent with `SendMessage`, open the original subagent to read the follow-up and its reply. Messages from other agents show the sender’s name when Claude records it. Nested agents stay under the agent that launched them.

Another Claude session on the host can send a message to a running conversation. Claude applies its [inbound message settings](https://code.claude.com/docs/en/cross-session-messaging#control-inbound-messages). Paseo shows delivered messages alongside the replies. Handle held messages in Claude Code before switching apps. A successful send does not confirm that the recipient processed it.

Paseo reads the host’s Claude metadata and leaves Claude’s settings and saved environments alone. Use the same account, organization and local worktree. Cloud sessions and sessions on another machine need a daemon where the transcript lives.

### Saved Desktop environments

Paseo uses the conversation’s model, effort and recorded folders, including folders added during the session. Saved environment values must match the host. Paseo keeps plan mode and starts other Desktop conversations in **Always Ask**. Choose the approval mode you want in Paseo. Desktop-only tools may be unavailable in the CLI.

If the preset or a folder is missing, a host variable differs, or Paseo cannot apply the tool policy, you can still read the saved history. Restore the original environment on the host and choose **Continue in Paseo**. A different account or a changed conversation branch can still prevent access.

## Does Claude Code cost extra in Paseo?

No. Claude Code usage in Paseo counts against your normal Claude plan limits. It does not require a separate pool of Agent SDK credits.

You still need a Claude plan that includes Claude Code, and your plan's normal usage limits apply.

## Use Claude Code in the Paseo terminal

Claude Code also works inside the Paseo terminal. Open a terminal in your workspace and run `claude` for the standard CLI experience.

You can use the terminal from Paseo's desktop, web, or mobile app. You keep access to your workspace, git changes, and other Paseo tools.

## See also

- [Supported providers](/docs/supported-providers), for other agents you can run alongside Claude Code.
- [Custom providers](/docs/custom-providers), for custom binaries, third-party endpoints, or multiple Claude profiles.
- [Paseo vs Claude Desktop](/alternatives/claude-desktop), for a feature comparison.
