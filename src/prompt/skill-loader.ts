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
  /** Full skill content — present when the skill is preloaded. */
  content?: string;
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

/** Load full skill content, for `preload_skills`. */
export async function preloadSkills(
  skillNames: string[],
  cwd: string,
  settingsManager: SettingsManager,
): Promise<PreloadedSkill[]> {
  const skills = await loadAllSkills(cwd, settingsManager);
  return skillNames.map((name) => {
    if (isUnsafeName(name)) {
      return { name, description: "", content: `(Skill "${name}" skipped: name contains path traversal characters)` };
    }
    const match = skills.find((s) => s.name === name);
    if (!match) {
      return {
        name,
        description: "",
        content: `(Skill "${name}" not found in .pi/skills/, .agents/skills/, or global skill locations)`,
      };
    }
    try {
      return { name, description: match.description, content: readFileSync(match.filePath, "utf-8").trim() };
    } catch {
      return {
        name,
        description: "",
        content: `(Skill "${name}" not found in .pi/skills/, .agents/skills/, or global skill locations)`,
      };
    }
  });
}

/**
 * Load skill metadata only (name, description, location) without full content.
 * Used for the skills whitelist — agent can read full content on-demand.
 */
export async function loadSkillMeta(
  skillNames: string[],
  cwd: string,
  settingsManager: SettingsManager,
): Promise<SkillMeta[]> {
  const skills = await loadAllSkills(cwd, settingsManager);
  return skillNames.map((name) => {
    const match = skills.find((s) => s.name === name);
    if (!match) {
      return { name, description: `(Skill "${name}" not found)`, location: "", disableModelInvocation: false };
    }
    return {
      name,
      description: match.description,
      location: match.filePath,
      disableModelInvocation: match.disableModelInvocation,
    };
  });
}
