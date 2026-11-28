/**
 * skill-loader.ts — Resolve skills with Pi's own resource resolution.
 *
 * Pi's package manager returns every skill location for a workspace — configured packages, the
 * `skills` setting, `<cwd>/.pi/skills`, ancestor `.agents/skills` and the user directories —
 * already filtered by settings entries and project trust. `loadSkills` then reads them with Pi's
 * own precedence (the first location holding a name wins) and its gitignore, symlink and
 * frontmatter handling. A name in an agent's `skills:` therefore means the same thing here as it
 * does in the parent session.
 */

import { readFileSync } from "node:fs";
import {
  DefaultPackageManager,
  getAgentDir,
  loadSkills,
  type SettingsManager,
  type Skill,
} from "@earendil-works/pi-coding-agent";
import { isUnsafeName } from "../utils.ts";

export interface PreloadedSkill {
  name: string;
  description: string;
  content: string;
}

export interface SkillMeta {
  name: string;
  description: string;
  location: string;
  /** Whether the skill should be excluded from the <available_skills> prompt block. */
  disableModelInvocation: boolean;
}

/** Every skill Pi resolves for `cwd`, under `settingsManager`'s settings and project trust. */
export async function loadAllSkills(cwd: string, settingsManager: SettingsManager): Promise<Skill[]> {
  const agentDir = getAgentDir();
  // A prompt build must never install a package, so a missing source is skipped: its skills stay
  // unavailable, and the child session's own resource loader reports the install failure.
  const resolved = await new DefaultPackageManager({ cwd, agentDir, settingsManager }).resolve(async () => "skip");
  const skillPaths = resolved.skills.filter((resource) => resource.enabled).map((resource) => resource.path);
  // includeDefaults stays off: Pi's resolver already lists the default skill directories.
  return loadSkills({ cwd, agentDir, skillPaths, includeDefaults: false }).skills;
}

/**
 * The line a model reads when a name resolved to nothing. It names no locations on purpose: Pi
 * resolves names from configured packages, the `skills` setting and the project and user
 * directories, so listing three of them would send the model looking in the wrong place.
 */
function notFoundText(name: string): string {
  return `(Skill "${name}" not found)`;
}

/** A resolved skill whose file did not yield its body: the name is fine, so the model must not hunt for it. */
function unreadableText(name: string): string {
  return `(Skill "${name}" was found but could not be read)`;
}

/** A name that could not even be a skill name: it is never looked up, so nothing about the pool is true of it. */
function unsafeNameText(name: string): string {
  return `(Skill "${name}" skipped: name contains path traversal characters)`;
}

/**
 * Load full skill content for `preload_skills`: the trimmed file body, read from the resolved pool.
 * A name that is unsafe, absent from the pool or unreadable becomes a placeholder instead, and the
 * placeholder says which, so a model is never told to look for a skill it already has.
 */
export function preloadSkills(pool: Skill[], skillNames: string[]): PreloadedSkill[] {
  return skillNames.map((name) => {
    if (isUnsafeName(name)) {
      return { name, description: "", content: unsafeNameText(name) };
    }
    const match = pool.find((s) => s.name === name);
    if (!match) {
      return { name, description: "", content: notFoundText(name) };
    }
    try {
      return { name, description: match.description, content: readFileSync(match.filePath, "utf-8").trim() };
    } catch {
      return { name, description: "", content: unreadableText(name) };
    }
  });
}

/** Metadata for the skills whitelist: the skill file is never read, the agent reads it on demand. */
export function loadSkillMeta(pool: Skill[], skillNames: string[]): SkillMeta[] {
  return skillNames.map((name) => {
    const match = pool.find((s) => s.name === name);
    if (!match) {
      return { name, description: notFoundText(name), location: "", disableModelInvocation: false };
    }
    return {
      name,
      description: match.description,
      location: match.filePath,
      disableModelInvocation: match.disableModelInvocation,
    };
  });
}
