# warelay

warelay lets one owner share their WhatsApp account with AI assistants: messages from chosen people are answered by an assistant, and the reply goes back on WhatsApp.

## People

**Owner**:
The person whose WhatsApp account warelay is linked to. The only authority over settings and policy.
_Avoid_: admin, user, operator

**Contact**:
A person who messages the owner's account and whom the owner has allowed warelay to answer.
_Avoid_: user, customer, client

**Control chat**:
The owner's own chat with themselves, where the owner manages warelay by sending commands.
_Avoid_: admin chat, console

## Conversations and projects

**Conversation**:
A named thread between one contact and the assistants. A contact has many conversations and exactly one active.
_Avoid_: chat, session, thread

**Active conversation**:
The conversation that receives a contact's next message.
_Avoid_: current chat

**Archived conversation**:
A conversation that no longer receives messages but can be listed and reopened.
_Avoid_: closed, deleted

**Project**:
A named container that gives conversations shared instructions and files. One warelay project links to at most one workspace per assistant.
_Avoid_: folder, workspace, space

**Linked workspace**:
The assistant-side project or workspace that a warelay project points to.
_Avoid_: provider project

**Assignment**:
The choice of project that a contact's new conversations start in.
_Avoid_: binding, mapping

**Retired project**:
A project that is hidden and cannot be assigned any more, but keeps its history and can be restored.
_Avoid_: deleted project, closed project

## Access

**Capability**:
One thing a contact may be allowed to do, such as starting a new conversation or choosing a project.
_Avoid_: permission, feature flag, right

**Role**:
A named preset of capabilities that a contact can be given.
_Avoid_: tier, level, group

**Policy**:
The capabilities a given contact has: a role plus any individual overrides.
_Avoid_: ACL, rules

## Assistants

**Assistant**:
An AI service warelay talks to on the owner's behalf, such as ChatGPT, Claude or Gemini.
_Avoid_: provider, model, bot

**Pause**:
The time an assistant is skipped after a usage limit or repeated failures to start.
_Avoid_: cooldown, limit

## Delivery

**Pending message**:
An incoming message that has been accepted but not yet answered.
_Avoid_: queued message, backlog

**Command**:
A message beginning with `/` that warelay acts on itself instead of forwarding to an assistant.
_Avoid_: slash command, instruction
