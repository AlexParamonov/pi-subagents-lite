/**
 * selector-descriptions.ts — Shared wording for the Agent and Workflow selector parameters.
 */

export const AGENT_SELECTOR_HEADER = "Available agent types:";
export const WORKFLOW_SELECTOR_HEADER = "Available workflows:";

/** One name and its description in a tool's selector listing. */
interface SelectorEntry {
  name: string;
  description: string;
}

/**
 * The selector's schema description: names joined by commas by default, or a header with one
 * `name: description` line each when descriptions are exposed. A blank description shows just the name.
 */
export function formatSelectorDescription(
  entries: readonly SelectorEntry[],
  header: string,
  exposeDescriptions: boolean,
): string {
  if (!exposeDescriptions) return entries.map(({ name }) => name).join(",");
  const lines = entries.map(({ name, description }) => {
    const trimmed = description.trim();
    return trimmed ? `${name}: ${trimmed}` : name;
  });
  return [header, ...lines].join("\n");
}
