---
status: proposed
---

# Retire the terminal dashboard for a background service and shared core services

The owner will run warelay as a background service with a native UI, and manage it from WhatsApp, so the terminal dashboard is to be retired. To keep behaviour and permission checks identical across the WhatsApp commands, the HTTP API and any UI, conversation, project and policy logic moves into core services that no interface owns, and the native UI talks only to the HTTP API.

Considered and rejected: keeping the terminal as the primary interface (blocks headless use and a native UI), and letting each interface carry its own logic (permission checks would drift between the terminal, WhatsApp and the API).
