---
type: Reference
title: WhatsApp commands
description: Contact commands, policy file location and owner control-chat commands in WhatsApp.
---

# WhatsApp commands

Enabled contacts and the owner's "Message yourself" control chat can run slash commands starting with `/`. Send `/help` to list commands you may use, or `/help <command>` (or `<command> -h`) for usage and an example. Messages from disabled contacts are ignored; commands a contact lacks get `Not available to you.` without revealing roles.

## Contact commands

| Command | Effect | Capability |
|---|---|---|
| `/help [command]` | List allowed commands or show usage | always |
| `/model [n\|name]` (`/m`) | List enabled assistants or switch your assistant | `model.choose` |
| `/new [title]` | Start a new active conversation in the default project | `conversation.new` |
| `/chats` (`/c`) | List conversations with stable numbers and ages | `conversation.list` |
| `/switch <n\|name>` | Make conversation `n` active (omit target for a pick list) | `conversation.switch` |
| `/rename <title>` | Rename the active conversation | `conversation.new` |
| `/archive [n\|name]` | Archive a conversation (default: active) | `conversation.new` |
| `/projects` | List your active projects | `project.list` / `project.switch` |
| `/project <n\|name\|none>` (`/p`) | Switch default project (or `none`) and open a chat | `project.switch` |
| `/project new <name>` | Create a project and assistant workspaces | `project.create` |
| `/project rename\|retire\|restore\|retry` | Manage your own projects | `project.create` |

Quoting a warelay reply routes follow-up messages back to that conversation when the contact holds `conversation.switch`.

## Policy file

Capabilities, roles and project quotas live in `policy.json` inside your data directory (default `~/.warelay/policy.json`) and reload automatically on valid edits. Built-in roles are `guest` (`chat`, `media`, `model.choose`), `member` (adds `conversation.*`) and `trusted` (adds `project.list`, `project.create`, `project.switch`, `status`).

## Owner commands (control chat only)

Owner commands work only in the account's own "Message yourself" chat. Destructive actions (`/disable`, `/policy`) ask for `yes` as the next message.

| Command | Effect |
|---|---|
| `/status` | Show connection, assistant pauses, contact and project counts |
| `/contacts` | List contacts with enabled state and role |
| `/enable <contact>`, `/disable <contact>` | Enable or pause forwarding for a contact |
| `/policy <contact> <role>` | Set a contact's role in `policy.json` |
| `/policy <contact> <capability> on\|off` | Override one capability for a contact |
| `/quota <contact> <n>` | Set a contact's active project limit |
| `/ttl <contact> <duration>` | Set conversation lifetime (`90m`, `12h`, `3d`, `never`) |
| `/projects all` | List every project across all owners |
| `/project new <name> [contact]` | Create a project for yourself or a contact |
| `/project link <n> <assistant> <link>` | Link an existing assistant workspace to a project |
| `/project assign <n> <contact>`, `/project unassign <contact>` | Transfer project ownership or clear a contact's default |
