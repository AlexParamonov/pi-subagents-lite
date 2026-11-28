/**
 * skill-loader.test.ts — Tests for skill resolution and prompt metadata.
 *
 * Which locations a skill name resolves in is Pi's decision (package manager + loadSkills), so the
 * "skill discovery" block runs those for real against fixture workspaces, one test per source class.
 * The other blocks hand a resolved pool to the metadata and preload helpers, which is all the code
 * they contain. How a pool entry renders into the prompt is prompts.ts's contract, tested there.
 */

import { describe, it, expect, beforeEach, afterEach } from "vite-plus/test";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { preloadSkills, loadSkillMeta, loadAllSkills } from "../../src/prompt/skill-loader.js";
import { SettingsManager, type Skill, type SourceInfo } from "@earendil-works/pi-coding-agent";
import { createSkillDir } from "../fixtures.js";

let fixtureRoot: string;
let tmpDir: string;
/** Fixture agent dir, via PI_CODING_AGENT_DIR, so no test reads the developer's own config. */
let agentDir: string;
let previousAgentDirEnv: string | undefined;

/** Build a minimal Skill object. */
function makeSkill(
  name: string,
  description: string,
  filePath: string,
  opts: { disableModelInvocation?: boolean } = {},
): Skill {
  return {
    name,
    description,
    filePath,
    baseDir: join(filePath, ".."),
    sourceInfo: {} as SourceInfo,
    disableModelInvocation: opts.disableModelInvocation ?? false,
  };
}

/** A SettingsManager for the fixture project, with the given agent settings and trust state. */
function settingsFor(project: string, settings: Record<string, unknown>, projectTrusted: boolean): SettingsManager {
  writeFileSync(join(agentDir, "settings.json"), JSON.stringify(settings));
  return SettingsManager.create(project, agentDir, { projectTrusted });
}

beforeEach(() => {
  fixtureRoot = mkdtempSync(join(tmpdir(), "skill-test-"));
  mkdirSync(join(fixtureRoot, ".git"));
  tmpDir = join(fixtureRoot, "project");
  mkdirSync(tmpDir);
  agentDir = join(fixtureRoot, "agent");
  mkdirSync(agentDir);
  previousAgentDirEnv = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;
});

afterEach(() => {
  rmSync(fixtureRoot, { recursive: true, force: true });
  if (previousAgentDirEnv === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = previousAgentDirEnv;
});

/* ------------------------------------------------------------------ */
/*  Skill discovery: the locations Pi resolves for a workspace        */
/* ------------------------------------------------------------------ */

describe("skill discovery", () => {
  /** A local pi package contributing `fixture-skill`, with the agent settings that configure it. */
  function makePackage(packageFilter?: Record<string, unknown>): {
    skillFile: string;
    settings: Record<string, unknown>;
  } {
    const packageDir = join(fixtureRoot, "packages", "fixture-package");
    const skillDir = join(packageDir, "skills", "fixture-skill");
    mkdirSync(skillDir, { recursive: true });
    writeFileSync(
      join(packageDir, "package.json"),
      JSON.stringify({ name: "fixture-package", pi: { skills: ["./skills"] } }),
    );
    writeFileSync(
      join(skillDir, "SKILL.md"),
      "---\nname: fixture-skill\ndescription: Provided by the fixture package\n---\n\nFixture body.",
    );
    const configured = packageFilter ? { source: packageDir, ...packageFilter } : packageDir;
    return { skillFile: join(skillDir, "SKILL.md"), settings: { packages: [configured] } };
  }

  it("resolves a skill contributed by a configured package", async () => {
    const { skillFile, settings } = makePackage();

    const pool = await loadAllSkills(tmpDir, settingsFor(tmpDir, settings, false));

    const skill = pool.find((s) => s.name === "fixture-skill");
    expect(skill?.description).toBe("Provided by the fixture package");
    expect(skill?.filePath).toBe(skillFile);
  });

  it("drops a package skill the settings filter switched off", async () => {
    const { settings } = makePackage({ skills: [] });

    const pool = await loadAllSkills(tmpDir, settingsFor(tmpDir, settings, false));

    expect(pool.some((s) => s.name === "fixture-skill")).toBe(false);
  });

  it("carries the body of a package-contributed skill into a preload", async () => {
    const { settings } = makePackage();
    const pool = await loadAllSkills(tmpDir, settingsFor(tmpDir, settings, false));

    const [block] = preloadSkills(pool, ["fixture-skill"]);

    expect(block.content).toContain("Fixture body.");
  });

  it("resolves a skill from an ancestor .agents/skills directory", async () => {
    const agentsSkillDir = join(tmpDir, ".agents", "skills", "anc-skill");
    mkdirSync(agentsSkillDir, { recursive: true });
    writeFileSync(
      join(agentsSkillDir, "SKILL.md"),
      "---\nname: anc-skill\ndescription: From .agents/skills\n---\n\nBody.",
    );

    const pool = await loadAllSkills(tmpDir, settingsFor(tmpDir, {}, true));

    expect(pool.find((s) => s.name === "anc-skill")?.description).toBe("From .agents/skills");
  });

  it("resolves a project skill from .pi/skills when the project is trusted", async () => {
    createSkillDir(tmpDir, "proj-skill", "From the project", "Project body.");

    const pool = await loadAllSkills(tmpDir, settingsFor(tmpDir, {}, true));

    expect(pool.find((s) => s.name === "proj-skill")?.description).toBe("From the project");
  });

  it("ignores an untrusted project's own skills", async () => {
    createSkillDir(tmpDir, "proj-skill", "From the project", "Project body.");

    const pool = await loadAllSkills(tmpDir, settingsFor(tmpDir, {}, false));

    expect(pool.some((s) => s.name === "proj-skill")).toBe(false);
  });
});

/* ------------------------------------------------------------------ */
/*  Unit: preloadSkills                                               */
/* ------------------------------------------------------------------ */

describe("preloadSkills", () => {
  it("loads full content and keeps the description", () => {
    const skillPath = join(tmpDir, ".pi", "skills", "tdd", "SKILL.md");
    mkdirSync(join(skillPath, ".."), { recursive: true });
    writeFileSync(skillPath, "---\nname: tdd\n---\n\n## TDD Steps\n1. Red\n2. Green\n3. Refactor");

    const result = preloadSkills([makeSkill("tdd", "Test-driven development workflow", skillPath)], ["tdd"]);

    expect(result).toEqual([
      {
        name: "tdd",
        description: "Test-driven development workflow",
        content: "---\nname: tdd\n---\n\n## TDD Steps\n1. Red\n2. Green\n3. Refactor",
      },
    ]);
  });

  it("reports a name the pool does not contain", () => {
    const result = preloadSkills([], ["nonexistent"]);

    expect(result[0].content).toContain("not found");
    expect(result[0].description).toBe("");
  });

  it("skips a name with path traversal characters", () => {
    const result = preloadSkills([], ["../../etc/passwd"]);

    expect(result[0].content).toContain("path traversal");
  });

  it("reports a pool entry whose file cannot be read", () => {
    const missingPath = join(tmpDir, ".pi", "skills", "gone", "SKILL.md");

    const result = preloadSkills([makeSkill("gone", "Was here", missingPath)], ["gone"]);

    expect(result[0].content).toContain("not found");
    expect(result[0].description).toBe("");
  });
});

/* ------------------------------------------------------------------ */
/*  Unit: loadSkillMeta                                               */
/* ------------------------------------------------------------------ */

describe("loadSkillMeta", () => {
  it("returns metadata only: the file is named, never read", () => {
    const skillPath = join(tmpDir, ".pi", "skills", "tdd", "SKILL.md");
    mkdirSync(join(skillPath, ".."), { recursive: true });
    writeFileSync(skillPath, "---\nname: tdd\n---\n\nSECRET_BODY_MARKER");

    const result = loadSkillMeta([makeSkill("tdd", "TDD workflow", skillPath)], ["tdd"]);

    expect(result).toEqual([
      { name: "tdd", description: "TDD workflow", location: skillPath, disableModelInvocation: false },
    ]);
  });

  it("reports a name the pool does not contain, with no location", () => {
    const result = loadSkillMeta([], ["nonexistent"]);

    expect(result).toEqual([
      {
        name: "nonexistent",
        description: '(Skill "nonexistent" not found)',
        location: "",
        disableModelInvocation: false,
      },
    ]);
  });

  it("threads disableModelInvocation so the prompt listing can hide the skill", () => {
    const skillPath = join(tmpDir, ".pi", "skills", "internal", "SKILL.md");
    const pool = [makeSkill("internal", "Internal tool", skillPath, { disableModelInvocation: true })];

    expect(loadSkillMeta(pool, ["internal"])[0].disableModelInvocation).toBe(true);
  });
});
