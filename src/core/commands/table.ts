import { adminCommands } from './admin.js';
import { conversationCommands } from './conversation.js';
import { helpCommand } from './help.js';
import { modelCommand } from './model.js';
import { projectCommands } from './project.js';
import type { CommandSpec } from './types.js';

/** The one source of truth for names, aliases, capabilities, usage and handlers; `/help`, gating and typo hints all read it. */
export const COMMANDS: readonly CommandSpec[] = [helpCommand, modelCommand, ...conversationCommands, ...projectCommands, ...adminCommands];
