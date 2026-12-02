---
type: Design
title: Conversation manager, project manager and policy
description: Proposed design for managing several conversations and projects per contact, a per-contact capability policy, and WhatsApp as the control plane. Not implemented yet.
---

# Conversation manager, project manager and policy

**Status: proposed. Nothing here exists in the code yet.** Terms follow [`CONTEXT.md`](../../CONTEXT.md). Open questions are collected at the end and will be settled before building.

## Why

- A contact has one saved conversation per assistant, and a new one opens only when the fixed lifetime expires ([Conversations](../concepts/conversations.md)). A contact cannot split topics.
- Projects are chosen only on the owner's terminal. They are raw links on a route, with no name, no lifecycle, and no way to create, share or retire one.
- Enabling a contact is the only access control. Every enabled contact can do everything the bridge offers.
- Management lives in the terminal dashboard. The owner wants it in WhatsApp, and wants a background service plus a native UI instead of the terminal.

## Model

```mermaid
flowchart LR
  Owner -->|sets| Policy
  Contact --> Policy
  Contact -->|has many| Conversation
  Contact -->|assignment| Project
  Conversation -->|starts in| Project
  Project -->|links| Workspace["Linked workspace (one per assistant)"]
```

- **Conversation.** Holds a title, a start time, its saved reference per assistant, its turn log and a state: active or archived. A contact has exactly one active conversation.
- **Project.** Holds a name, a state (active or retired) and at most one linked workspace per assistant. Projects are owner-level records, kept apart from any one contact.
- **Policy.** A role plus per-capability overrides, stored on each contact.

## Conversation manager

| Command | Effect | Capability |
|---|---|---|
| `/new [title]` | Archives nothing; starts a new active conversation. The previous one stays listed. | `conversation.new` |
| `/chats` | Lists this contact's conversations, newest first, with number, title and age. | `conversation.list` |
| `/switch <number or title>` | Makes that conversation active. | `conversation.switch` |
| `/rename <title>` | Renames the active conversation. | `conversation.new` |
| `/archive [number]` | Archives a conversation; archiving the active one starts a new one on the next message. | `conversation.new` |

- **Automatic expiry.** The existing lifetime now archives the active conversation. The next message starts a new one. Nothing is deleted.
- **Reply routing.** When a contact quotes one of warelay's replies, the message goes to the conversation that produced that reply, even if it is not active. This is the WhatsApp-native way to continue an older topic.
- **While busy.** A conversation command waits for the contact's in-flight reply to finish, then applies. It never changes a conversation mid-delivery.
- **Provider references.** A conversation keeps its own reference per assistant. Switching never moves a chat between projects.

## Project manager

A project is created, linked, assigned, used and retired. Only warelay's own record changes. warelay never deletes anything on an assistant's site.

| Command | Effect | Capability |
|---|---|---|
| `/projects` | Lists active projects by name. | `project.list` |
| `/project` | Shows this contact's assignment and the active conversation's project. | `project.list` |
| `/project use <name>` | Starts a new conversation in that project. Assistant chats cannot move between projects, so using a project always opens a new conversation. | `project.use` |
| `/project new <name>` | Creates an empty project with no linked workspace. Owner only. | `project.manage` |
| `/project link <name> <assistant> <link>` | Links an existing assistant-side project to it. The link is validated and canonicalised as today. Owner only. | `project.manage` |
| `/project assign <name> <contact>` | Sets the contact's assignment: where its new conversations start by default. Owner only. | `project.manage` |
| `/project unassign <contact>` | Clears the assignment. Owner only. | `project.manage` |
| `/project rename <name> <new name>` | Renames a project. Owner only. | `project.manage` |
| `/project retire <name>` | Retires the project. Owner only. | `project.manage` |
| `/project restore <name>` | Restores a retired project. Owner only. | `project.manage` |

- **Create.** `new` makes a warelay record. The assistant-side workspace is linked afterwards with `link`. Creating the workspace itself by driving the assistant's website is a later, separate decision, because it is UI automation of account settings.
- **Assignment versus use.** An assignment is the default for a contact's new conversations. `use` picks a project for one new conversation and does not change the assignment.
- **Retire.** A retired project is hidden from lists and cannot be assigned or used. Conversations already inside it keep working until archived. Contacts assigned to it fall back to no project for new conversations, and the owner is told who. Restoring brings it back; existing links and conversations are intact.
- **No deletion.** There is no delete. Retiring is the end state, and history stays.
- **Sharing.** Today a project belongs to one contact, which is enforced in the store. Whether projects may be shared is an open question below.

## Policy

**Capabilities**

`chat`, `media`, `conversation.new`, `conversation.list`, `conversation.switch`, `project.list`, `project.use`, `project.manage`, `assistant.choose`, `status`, `admin`.

**Roles** (presets; the owner can override any single capability per contact)

| Role | Capabilities |
|---|---|
| guest | `chat`, `media` |
| member | guest + `conversation.new`, `conversation.list`, `conversation.switch` |
| trusted | member + `project.list`, `project.use`, `status` |
| owner | everything, including `project.manage`, `assistant.choose`, `admin` |

- **One gate.** A single `can(contact, capability)` check runs in the command dispatcher and in message intake. A denied command gets a short reply and nothing is forwarded.
- **No surprise on upgrade.** Existing contacts migrate as guest, which equals today's behaviour. Nothing new is allowed until the owner grants it.
- **Owner is not grantable.** `project.manage`, `assistant.choose` and `admin` are honoured only from the control chat. A policy cannot give them to a contact, so a contact cannot reconfigure warelay.
- **Unknown commands.** A message starting with `/` that is not a known command is forwarded as a normal message, so paths and other slashes still reach the assistant. A command the contact lacks the capability for is answered as denied, not forwarded.
- **Safe parsing.** Only the first word, after any quote prefix, decides whether a message is a command. A command never reaches an assistant, and is handled before the pending-message queue so a restart cannot replay it.

## Control chat

The owner manages warelay from their own chat. Authority comes from that chat only: warelay is a linked device of the owner's account, so its messages come from the owner's devices.

- `/status`: connection, assistants and pauses, counts.
- `/contacts`, `/enable <contact>`, `/disable <contact>`.
- `/policy <contact> <role>` and `/policy <contact> <capability> on|off`.
- `/ttl <contact> <duration>`, `/assistants`, `/pause`, `/resume`.
- The project commands above.
- Destructive or broad changes ask for a reply of `yes` before they apply.

Alerts (see issue #4) reach the owner here when WhatsApp is up, and through a webhook when it is not.

## One command layer, many clients

```mermaid
flowchart TB
  WA["WhatsApp commands"] --> Services
  API["HTTP API + events"] --> Services
  TUI["Terminal dashboard (until retired)"] --> Services
  Services["Conversation / Project / Policy services"] --> State["state.json"]
  UI["Native UI"] --> API
```

Conversation, project and policy logic lives in core services that no interface owns. The WhatsApp parser, the HTTP API and the terminal call the same service methods, so behaviour and permission checks cannot drift. The native UI is a client of the HTTP API.

## Retiring the terminal dashboard

1. Every terminal action exists in the HTTP API and the control chat.
2. The background service installs and runs without a terminal: launchd on macOS, systemd on Linux, with logs and restart.
3. The terminal becomes a thin client, then is removed. First-run setup moves to the service and the web or native UI.
4. The owner builds the native UI against the HTTP API and its event stream. The API needs a versioned, documented schema first.

## Saved data (state version 4)

- Each route gains a policy (role and overrides).
- Conversations become a list per contact. The current saved conversation of each route becomes its first conversation, active, with its existing references and start time.
- Projects become a top-level registry. Each route's current project links become one project per route, named after the contact, assigned to that contact.
- Pending messages record the conversation they belong to.
- Older files migrate in memory like versions 1 and 2 do today, with the old file kept as a backup.

## Phases

1. Settle the open questions; record the decisions.
2. State version 4 and the three core services, with tests for migration and the policy gate.
3. WhatsApp commands for conversations and projects, with the policy gate.
4. Control chat and API parity.
5. Background service, then remove the terminal.
6. Issue #4 on top: counters, status and alerts.

## Risks

- **Quota.** `/projects` and `/project use` must not trigger an assistant call or a BrowserOS round trip; the registry is warelay's own.
- **Commands versus delivery.** A command racing an in-flight reply, or replayed after a restart, must apply exactly once and in order.
- **Handoff.** The turn log used to hand a conversation over between assistants becomes per conversation.
- **Leakage.** Project names and conversation titles shown to a contact must be only that contact's own, and only the projects policy allows.
- **Wrong target.** `assign` and `use` act on a name; names must be unique among active projects, and ambiguous input is refused.

## Open questions

1. Policy shape: fixed roles with overrides, or a plain per-contact capability list?
2. Projects: global and shareable, or one contact each as today? Sharing needs the memory and privacy warning from [Conversations](../concepts/conversations.md#projects) to apply to every contact on the project.
3. Does a new conversation carry any summary of the old one, or start cold?
4. Is the control chat the only owner authority, or can the owner name more admin numbers?
5. The native UI transport: loopback HTTP with the token, or something else?
6. Should creating a workspace on an assistant's site ever be automated?
