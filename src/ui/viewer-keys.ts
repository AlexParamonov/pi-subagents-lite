/**
 * viewer-keys.ts — Scroll and display-toggle key matchers for the conversation viewer.
 *
 * Resolves `tui.select.*` and pi's display toggles through the user's keybindings
 * when pi provides a manager, falling back to their defaults otherwise. The
 * viewer's k/j and shift+arrow aliases always work alongside whatever is bound.
 */

import { type KeyId, matchesKey } from "@earendil-works/pi-tui";

/** The `tui.select.*` keybinding ids the viewer resolves. */
export type ViewerScrollKeybinding = "tui.select.up" | "tui.select.down" | "tui.select.pageUp" | "tui.select.pageDown";

/** Every keybinding id the viewer resolves: scrolling plus pi's display toggles. */
export type ViewerKeybinding = ViewerScrollKeybinding | "app.tools.expand" | "app.thinking.toggle";

/** Structural subset of pi-tui's `KeybindingsManager` (which satisfies it). */
export interface ViewerKeybindings {
  matches(data: string, keybinding: ViewerKeybinding): boolean;
  /** Keys bound to an id, for on-screen hints. Optional so partial managers still work. */
  getKeys?(keybinding: ViewerKeybinding): readonly string[];
}

/** pi's defaults; used when no keybinding manager is available. */
const DEFAULT_EXPAND_KEY: KeyId = "ctrl+o";
const DEFAULT_THINKING_KEY: KeyId = "ctrl+t";

/** The footer's short form of pi's modifier names; a modifier missing here stays as pi writes it. */
const KEY_PREFIXES = new Map([
  ["ctrl", "C-"],
  ["alt", "M-"],
  ["shift", "S-"],
]);

export interface ViewerKeys {
  scrollUp(data: string): boolean;
  scrollDown(data: string): boolean;
  pageUp(data: string): boolean;
  pageDown(data: string): boolean;
  /** pi's `app.tools.expand` (ctrl+o by default): toggle collapsed/expanded tool output. */
  toggleExpand(data: string): boolean;
  /** pi's `app.thinking.toggle` (ctrl+t by default): toggle thinking visibility. */
  toggleThinking(data: string): boolean;
  /** Label of the key bound to `toggleExpand`, or undefined when the action is unbound. */
  expandHint(): string | undefined;
  /** Label of the key bound to `toggleThinking`, or undefined when the action is unbound. */
  thinkingHint(): string | undefined;
}

export function createViewerKeys(keybindings?: ViewerKeybindings): ViewerKeys {
  const matches = (data: string, id: ViewerKeybinding, fallback: KeyId): boolean =>
    keybindings ? keybindings.matches(data, id) : matchesKey(data, fallback);
  const hint = (id: ViewerKeybinding, fallback: KeyId): string | undefined => {
    const keys = keybindings?.getKeys?.(id);
    if (keys === undefined) return fallback;
    return keys.length > 0 ? keys.join("/") : undefined;
  };
  return {
    scrollUp: (data) => matches(data, "tui.select.up", "up") || matchesKey(data, "k"),
    scrollDown: (data) => matches(data, "tui.select.down", "down") || matchesKey(data, "j"),
    pageUp: (data) => matches(data, "tui.select.pageUp", "pageUp") || matchesKey(data, "shift+up"),
    pageDown: (data) => matches(data, "tui.select.pageDown", "pageDown") || matchesKey(data, "shift+down"),
    toggleExpand: (data) => matches(data, "app.tools.expand", DEFAULT_EXPAND_KEY),
    toggleThinking: (data) => matches(data, "app.thinking.toggle", DEFAULT_THINKING_KEY),
    expandHint: () => hint("app.tools.expand", DEFAULT_EXPAND_KEY),
    thinkingHint: () => hint("app.thinking.toggle", DEFAULT_THINKING_KEY),
  };
}

/** A key label from {@link ViewerKeys.expandHint} in the footer's notation: `ctrl+o` is `C-o`. */
export function keyLabel(label: string): string {
  return label.replace(/([a-z]+)\+/g, (modifier) => KEY_PREFIXES.get(modifier.slice(0, -1)) ?? modifier);
}
