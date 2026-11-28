/**
 * skill-loader.test.ts — Tests for skill resolution and prompt integration.
 *
 * Which locations a skill name resolves in is Pi's decision (package manager + loadSkills), so the
 * "skill discovery" block runs those for real against fixture workspaces. The other blocks hand a
 * resolved pool to the metadata and preload helpers, which is all the code they contain.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from "vite-plus/test";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { preloadSkills, loadSkillMeta, loadAllSkills } from "../../src/prompt/skill-loader.js";
import { buildAgentPrompt } from "../../src/prompt/prompts.js";
import type { AgentConfig } from "../../src/agents/types.js";
import type { EnvInfo } from "../../src/types.js";
import { SettingsManager, type Skill, type SourceInfo } from "@earendil-works/pi-coding-agent";
import { createSkillDir, createFlatSkill } from "../fixtures.js";

const { mockLoadSkills } = vi.hoisted(() => ({ mockLoadSkills: vi.fn() }));

vi.mock("@earendil-works/pi-coding-agent", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@earendil-works/pi-coding-agent")>()),
  loadSkills: mockLoadSkills,
}));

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

  // Default: no skills from any source
  mockLoadSkills.mockReturnValue({ skills: [], diagnostics: [] });
});

afterEach(() => {
  rmSync(fixtureRoot, { recursive: true, force: true });
  if (previousAgentDirEnv === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = previousAgentDirEnv;
  vi.clearAllMocks();
});

/* ------------------------------------------------------------------ */
/*  Unit: loadAllSkills                                               */
/* ------------------------------------------------------------------ */

describe("loadAllSkills", () => {
  it("returns the skills Pi resolved for the workspace", async () => {
    const tddSkill = makeSkill("tdd", "TDD workflow", join(tmpDir, ".pi", "skills", "tdd", "SKILL.md"));
    mockLoadSkills.mockReturnValue({ skills: [tddSkill], diagnostics: [] });

    const result = await loadAllSkills(tmpDir, settingsFor(tmpDir, {}, true));

    expect(result).toHaveLength(1);
    expect(result[0].name).toBe("tdd");
    expect(mockLoadSkills).toHaveBeenCalledWith(expect.objectContaining({ cwd: tmpDir, includeDefaults: false }));
  });
});

/* ------------------------------------------------------------------ */
/*  Skill discovery: the locations Pi resolves for a workspace        */
/* ------------------------------------------------------------------ */

/**
 * Pi decides which locations a name resolves in: configured packages, the `skills` setting,
 * `<cwd>/.pi/skills`, ancestor `.agents/skills` and the user directories. Pi's own loading is
 * restored here, because a mocked loader would pin nothing about discovery.
 */
describe("skill discovery", () => {
  beforeEach(async () => {
    const actual = await vi.importActual<typeof import("@earendil-works/pi-coding-agent")>(
      "@earendil-works/pi-coding-agent",
    );
    mockLoadSkills.mockImplementation(actual.loadSkills);
  });

  /** A local pi package contributing `maintain-tests`, with the agent settings that configure it. */
  function makePackage(packageFilter?: Record<string, unknown>): {
    skillFile: string;
    settings: Record<string, unknown>;
  } {
    const packageDir = join(fixtureRoot, "packages", "be-reasonable");
    const skillDir = join(packageDir, "skills", "maintain-tests");
    mkdirSync(skillDir, { recursive: true });
    writeFileSync(
      join(packageDir, "package.json"),
      JSON.stringify({ name: "be-reasonable", pi: { skills: ["./skills"] } }),
    );
    writeFileSync(
      join(skillDir, "SKILL.md"),
      "---\nname: maintain-tests\ndescription: Keep tests on behaviour\n---\n\nAssert behaviour only.",
    );
    const configured = packageFilter ? { source: packageDir, ...packageFilter } : packageDir;
    return { skillFile: join(skillDir, "SKILL.md"), settings: { packages: [configured] } };
  }

  it("resolves a skill contributed by a configured package", async () => {
    const { skillFile, settings } = makePackage();

    const pool = await loadAllSkills(tmpDir, settingsFor(tmpDir, settings, false));

    const skill = pool.find((s) => s.name === "maintain-tests");
    expect(skill?.description).toBe("Keep tests on behaviour");
    expect(skill?.filePath).toBe(skillFile);
  });

  it("drops a package skill the settings filter switched off", async () => {
    const { settings } = makePackage({ skills: [] });

    const pool = await loadAllSkills(tmpDir, settingsFor(tmpDir, settings, false));

    expect(pool.some((s) => s.name === "maintain-tests")).toBe(false);
  });

  it("carries the body of a package-contributed skill into a preload", async () => {
    const { settings } = makePackage();
    const pool = await loadAllSkills(tmpDir, settingsFor(tmpDir, settings, false));

    const [block] = preloadSkills(pool, ["maintain-tests"]);

    expect(block.content).toContain("Assert behaviour only.");
  });

  it("resolves a project skill from .pi/skills when the project is trusted", async () => {
    createSkillDir(tmpDir, "proj-skill", "From the project", "Project body.");

    const pool = await loadAllSkills(tmpDir, settingsFor(tmpDir, {}, true));

    expect(pool.find((s) => s.name === "proj-skill")?.description).toBe("From the project");
  });

  it("resolves a flat skill file in .pi/skills", async () => {
    createFlatSkill(tmpDir, "flat-skill", "Flat file", "Flat body.");

    const pool = await loadAllSkills(tmpDir, settingsFor(tmpDir, {}, true));

    expect(pool.find((s) => s.name === "flat-skill")?.filePath).toBe(join(tmpDir, ".pi", "skills", "flat-skill.md"));
  });

  it("ignores an untrusted project's own skills", async () => {
    createSkillDir(tmpDir, "proj-skill", "From the project", "Project body.");

    const pool = await loadAllSkills(tmpDir, settingsFor(tmpDir, {}, false));

    expect(pool.some((s) => s.name === "proj-skill")).toBe(false);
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

    expect(result).toHaveLength(1);
    expect(result[0].name).toBe("tdd");
    expect(result[0].description).toBe("Test-driven development workflow");
    expect(result[0].content).toContain("## TDD Steps");
    expect(result[0].content).toContain("1. Red");
  });

  it("returns error message for missing skill", () => {
    const result = preloadSkills([], ["nonexistent"]);

    expect(result).toHaveLength(1);
    expect(result[0].name).toBe("nonexistent");
    expect(result[0].content).toContain("not found");
    expect(result[0].description).toBe("");
  });

  it("skips a name with path traversal characters", () => {
    const result = preloadSkills([], ["../../etc/passwd"]);

    expect(result[0].content).toContain("path traversal");
  });

  it("returns empty description when Skill has no description", () => {
    const skillPath = join(tmpDir, ".pi", "skills", "plain", "SKILL.md");
    mkdirSync(join(skillPath, ".."), { recursive: true });
    writeFileSync(skillPath, "Just body text, no frontmatter.");

    const result = preloadSkills([makeSkill("plain", "", skillPath)], ["plain"]);

    expect(result[0].description).toBe("");
  });

  it("handles file read errors gracefully", () => {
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
  it("returns metadata only, without the body", () => {
    const skillPath = join(tmpDir, ".pi", "skills", "tdd", "SKILL.md");

    const result = loadSkillMeta([makeSkill("tdd", "Test-driven development workflow", skillPath)], ["tdd"]);

    expect(result).toHaveLength(1);
    expect(result[0].name).toBe("tdd");
    expect(result[0].description).toBe("Test-driven development workflow");
    expect(result[0].location).toBe(skillPath);
  });

  it("returns not-found description for missing skill", () => {
    const result = loadSkillMeta([], ["nonexistent"]);

    expect(result).toHaveLength(1);
    expect(result[0].name).toBe("nonexistent");
    expect(result[0].description).toContain("not found");
    expect(result[0].location).toBe("");
  });

  it("loads multiple skills metadata, in the requested order", () => {
    const pool = [
      makeSkill("debug", "Debug workflow", join(tmpDir, ".pi", "skills", "debug", "SKILL.md")),
      makeSkill("tdd", "TDD workflow", join(tmpDir, ".pi", "skills", "tdd", "SKILL.md")),
    ];

    const result = loadSkillMeta(pool, ["tdd", "debug"]);

    expect(result.map((m) => m.name)).toEqual(["tdd", "debug"]);
    expect(result[0].description).toBe("TDD workflow");
    expect(result[1].description).toBe("Debug workflow");
  });

  it("threads disableModelInvocation from loaded skill", () => {
    const skillPath = join(tmpDir, ".pi", "skills", "internal", "SKILL.md");
    const pool = [makeSkill("internal", "Internal tool", skillPath, { disableModelInvocation: true })];

    const result = loadSkillMeta(pool, ["internal"]);

    expect(result[0].disableModelInvocation).toBe(true);
  });

  it("defaults disableModelInvocation to false for missing skill", () => {
    const result = loadSkillMeta([], ["nonexistent"]);

    expect(result[0].disableModelInvocation).toBe(false);
  });
});

/* ------------------------------------------------------------------ */
/*  Integration: prompt building with secret token proof              */
/* ------------------------------------------------------------------ */

const SECRET_TOKEN = "PROOF_TOKEN_ALPHA_7X9K2M";
const BODY_MARKER = "This line proves full content was loaded";

const baseConfig: AgentConfig = {
  name: "test-agent",
  description: "Test agent",
  extensions: true,
  skills: true,
  systemPrompt: "You are a test agent.",
};

const env: EnvInfo = {
  isGitRepo: true,
  branch: "main",
  platform: "linux",
};

/** The one skill the prompt tests carry, written for real so a preload can read it. */
function createProofSkill(): Skill {
  createSkillDir(
    tmpDir,
    "proof-skill",
    "Skill with secret token",
    `## Secret Token\n${SECRET_TOKEN}\n\n${BODY_MARKER}`,
  );
  return makeSkill("proof-skill", "Skill with secret token", join(tmpDir, ".pi", "skills", "proof-skill", "SKILL.md"));
}

describe("Prompt integration: whitelist excludes body", () => {
  it("available_skills has metadata but NOT secret token", () => {
    const proofSkill = createProofSkill();

    const metas = loadSkillMeta([proofSkill], ["proof-skill"]);
    const prompt = buildAgentPrompt(baseConfig, tmpDir, env, { skillMetas: metas });

    expect(prompt).toContain("<available_skills>");
    expect(prompt).toContain("<name>proof-skill</name>");
    expect(prompt).toContain("<description>Skill with secret token</description>");
    expect(prompt).toContain("Use the read tool to load a skill's file");

    expect(prompt).not.toContain(SECRET_TOKEN);
    expect(prompt).not.toContain(BODY_MARKER);
  });
});

describe("Prompt integration: preload in available_skills with content tag", () => {
  it("Preloaded skill appears in available_skills with content tag", () => {
    const proofSkill = createProofSkill();

    const blocks = preloadSkills([proofSkill], ["proof-skill"]);
    const prompt = buildAgentPrompt(baseConfig, tmpDir, env, { skillBlocks: blocks });

    expect(prompt).toContain("<available_skills>");
    expect(prompt).toContain(
      "<skill><name>proof-skill</name><description>Skill with secret token</description><content>",
    );
    expect(prompt).toContain(SECRET_TOKEN);
    expect(prompt).toContain(BODY_MARKER);
    expect(prompt).toContain("</content></skill>");
    expect(prompt).not.toContain("# Preloaded Skill:");
  });
});

describe("Prompt integration: both together", () => {
  it("metadata skill has no secret, preloaded skill has secret in content tag", () => {
    const proofSkill = createProofSkill();
    createSkillDir(tmpDir, "other-skill", "Another skill", "OTHER_SECRET_123");
    const otherSkill = makeSkill(
      "other-skill",
      "Another skill",
      join(tmpDir, ".pi", "skills", "other-skill", "SKILL.md"),
    );

    const metas = loadSkillMeta([proofSkill], ["proof-skill"]);
    const blocks = preloadSkills([otherSkill], ["other-skill"]);
    const prompt = buildAgentPrompt(baseConfig, tmpDir, env, { skillMetas: metas, skillBlocks: blocks });

    // Single available_skills block
    const blockCount = (prompt.match(/<available_skills>/g) || []).length;
    expect(blockCount).toBe(1);

    // proof-skill: metadata only (location) — from formatSkillsForPrompt
    expect(prompt).toContain("<name>proof-skill</name>");
    expect(prompt).toContain("<description>Skill with secret token</description>");
    expect(prompt).not.toContain(SECRET_TOKEN);

    // other-skill: preloaded (content tag)
    expect(prompt).toContain("<skill><name>other-skill</name><description>Another skill</description><content>");
    expect(prompt).toContain("OTHER_SECRET_123");

    expect(prompt).not.toContain("# Preloaded Skill:");
  });
});
