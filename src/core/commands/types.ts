import type { Capability, CommandContext, CommandServices } from '../ports.js';
import type { MenuStore } from './menu.js';

export type Can = (capability: Capability) => boolean;

export interface Call {
  ctx: CommandContext;
  services: CommandServices;
  menus: MenuStore;
  /** The whole command table, for `/help`. */
  commands: readonly CommandSpec[];
  /** Words after the command, original case. */
  args: string[];
  can: Can;
}

/** A handler asks for the usage line instead of replying: `key` picks one variant, `null` shows them all. */
export interface UsageRequest { usage: string | null }
export type HandlerResult = string | UsageRequest;

export interface UsageVariant {
  key: string;
  text: string | ((can: Can) => string);
  /** Any one of these shows the line; defaults to the command's own capabilities. */
  needs?: readonly Capability[];
}

export interface ExampleLine { text: string; needs?: readonly Capability[] }

export interface CommandSpec {
  name: string;
  aliases: readonly string[];
  /** Allowed when the contact has any one of these; `null` means always. The single source for gating and `/help`. */
  needs: readonly Capability[] | null;
  /** `/new [title]`: the short form shown in the `/help` list. */
  synopsis: string;
  summary: string;
  usage: readonly UsageVariant[];
  examples: readonly ExampleLine[];
  /** The handler reads `-h` and `--help` itself. */
  selfHelp?: boolean;
  handler(call: Call): Promise<HandlerResult>;
}
