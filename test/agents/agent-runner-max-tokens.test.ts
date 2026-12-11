import { describe, it, expect, beforeEach } from "vite-plus/test";
import { fakeCtx, fakePi as makeFakePi } from "../fixtures.js";
import { withCompatField } from "../pi-boundaries.js";
import {
  mockModules,
  defaultAgentConfig,
  resetMocks,
  createMockSession,
  makeMockModel,
  type MockSession,
} from "./agent-runner-mocks.js";
import { runAgent } from "../../src/agents/agent-runner.js";

const fakePi = makeFakePi();

describe("runAgent — maxTokens: front matter to provider payload", () => {
  let session: MockSession;

  beforeEach(() => {
    resetMocks();
    fakePi.exec.mockResolvedValue({ code: 0, stdout: "true" });

    session = createMockSession();
    session.getActiveToolNames.mockReturnValue(["read", "bash", "edit"]);
    session.agent = { onPayload: undefined };
    mockModules.mockCreateAgentSession.mockResolvedValue({ session, extensionsResult: {} });
  });

  /**
   * Run one spawn and return the provider payload the request hook produces.
   * `agent` is the frontmatter (maxTokens 4096 unless overridden), `spawn` the run options.
   */
  async function payloadFor(
    model: ReturnType<typeof makeMockModel>,
    payload: Record<string, unknown>,
    opts: { agent?: Record<string, unknown>; spawn?: Record<string, unknown> } = {},
  ): Promise<Record<string, unknown>> {
    mockModules.mockGetAgentConfig.mockReturnValue({ ...defaultAgentConfig, maxTokens: 4096, ...opts.agent });
    await runAgent(fakeCtx(), "test-agent", "do something", { pi: fakePi, model, ...opts.spawn });
    return (await session.agent.onPayload!(payload, model)) as Record<string, unknown>;
  }

  it("max_tokens in agent config ends up in the provider request payload", async () => {
    const model = makeMockModel({
      id: "llama-3.1-8b",
      name: "Llama 3.1 8B",
      provider: "vllm",
      baseUrl: "http://localhost:8000/v1",
      compat: { maxTokensField: "max_tokens" },
    });

    const finalPayload = await payloadFor(model, {
      model: "llama-3.1-8b",
      messages: [{ role: "user", content: "do something" }],
      stream: true,
    });

    expect(finalPayload.max_tokens).toBe(4096);
    expect(finalPayload.model).toBe("llama-3.1-8b");
    expect(finalPayload.stream).toBe(true);
  });

  it("uses max_completion_tokens when the provider requires it", async () => {
    const model = makeMockModel({ compat: { maxTokensField: "max_completion_tokens" } });

    const finalPayload = await payloadFor(
      model,
      { model: "some-model", messages: [{ role: "user", content: "do something" }] },
      { agent: { maxTokens: 8192 } },
    );

    expect(finalPayload.max_completion_tokens).toBe(8192);
    expect(finalPayload.max_tokens).toBeUndefined();
  });

  it("resolves the field via pi's compat chain when model compat is silent", async () => {
    // A model absent from the generated catalog has no compat. The extension must
    // resolve the field exactly like pi does (detection finds no max_tokens family
    // → max_completion_tokens), not default to max_tokens, or the provider rejects.
    const model = makeMockModel({
      id: "custom-model",
      name: "Custom Model",
      provider: "opencode-go",
      baseUrl: "https://opencode.ai/zen/go/v1",
    });

    const finalPayload = await payloadFor(model, {
      model: "custom-model",
      messages: [{ role: "user", content: "do something" }],
    });

    expect(finalPayload.max_completion_tokens).toBe(4096);
    expect(finalPayload.max_tokens).toBeUndefined();
  });

  it("keeps max_tokens injection for non-openai-completions APIs (anthropic-messages)", async () => {
    // The compat chain is openai-completions-only. For other APIs the hook keeps
    // the max_tokens injection: it matches anthropic's native field, and the wrong
    // field here would silently drop the user's limit.
    const model = makeMockModel({
      id: "claude-sonnet",
      name: "Claude Sonnet",
      provider: "anthropic",
      api: "anthropic-messages",
      baseUrl: "https://api.anthropic.com",
    });

    const finalPayload = await payloadFor(model, {
      model: "claude-sonnet",
      messages: [{ role: "user", content: "do something" }],
    });

    expect(finalPayload.max_tokens).toBe(4096);
    expect(finalPayload.max_completion_tokens).toBeUndefined();
  });

  it("overrides pi's existing max_output_tokens for OpenAI Responses", async () => {
    // Pi builds this field for API-key requests; the agent cap replaces its default.
    const model = makeMockModel({
      id: "gpt-5.4",
      name: "GPT-5.4",
      provider: "openai",
      api: "openai-responses",
      baseUrl: "https://api.openai.com/v1",
    });

    const finalPayload = await payloadFor(model, {
      model: "gpt-5.4",
      input: [],
      stream: true,
      max_output_tokens: 16384,
    });

    expect(finalPayload.max_output_tokens).toBe(4096);
    expect(finalPayload.max_tokens).toBeUndefined();
  });

  it("does not restore max_output_tokens omitted by pi for OpenAI ChatGPT sign-in", async () => {
    const model = makeMockModel({
      id: "gpt-5.4",
      name: "GPT-5.4",
      provider: "openai",
      api: "openai-responses",
      baseUrl: "https://api.openai.com/v1",
    });

    const oauthPayload = { model: "gpt-5.4", input: [], stream: true };
    const finalPayload = await payloadFor(model, oauthPayload);

    expect(finalPayload).toEqual(oauthPayload);
  });

  it("clamps small maxTokens to pi's responses minimum for openai-responses", async () => {
    // OpenAI Responses rejects max_output_tokens below 16 (pi issue #6265);
    // pi clamps with Math.max(maxTokens, 16).
    const model = makeMockModel({ api: "openai-responses" });

    const finalPayload = await payloadFor(
      model,
      { model: "m", messages: [], max_output_tokens: 16384 },
      { agent: { maxTokens: 8 } },
    );

    expect(finalPayload.max_output_tokens).toBe(16);
  });

  it("injects no output limit when supportsMaxOutputTokens is false", async () => {
    // Newer pi-ai releases only send the responses field when
    // compat.supportsMaxOutputTokens (default true); some gateways reject it.
    const model = withCompatField(makeMockModel({ api: "openai-responses" }), { supportsMaxOutputTokens: false });

    const rawPayload = { model: "m", messages: [] };
    const finalPayload = await payloadFor(model, rawPayload);

    expect(finalPayload).toEqual(rawPayload);
  });

  it("injects max_output_tokens for azure-openai-responses models", async () => {
    const model = makeMockModel({ api: "azure-openai-responses" });

    const finalPayload = await payloadFor(model, { model: "m", messages: [] });

    expect(finalPayload.max_output_tokens).toBe(4096);
    expect(finalPayload.max_tokens).toBeUndefined();
  });

  it("resolves the field from the per-request model when the model changed mid-run", async () => {
    // setModel can swap the model mid-run; pi's base params follow the new model,
    // so the hook must resolve the field per request, not from the spawn-time model.
    const initialModel = makeMockModel({
      id: "deepseek-chat",
      name: "DeepSeek Chat",
      provider: "deepseek",
      baseUrl: "https://api.deepseek.com/v1",
    });
    mockModules.mockGetAgentConfig.mockReturnValue({ ...defaultAgentConfig, maxTokens: 4096 });
    await runAgent(fakeCtx(), "test-agent", "do something", { pi: fakePi, model: initialModel });

    const switchedModel = makeMockModel({
      id: "custom-model",
      name: "Custom Model",
      provider: "opencode-go",
      baseUrl: "https://opencode.ai/zen/go/v1",
    });
    const finalPayload = (await session.agent.onPayload!(
      { model: "custom-model", messages: [{ role: "user", content: "do something" }] },
      switchedModel,
    )) as Record<string, unknown>;

    expect(finalPayload.max_completion_tokens).toBe(4096);
    expect(finalPayload.max_tokens).toBeUndefined();
  });

  it("no max_tokens injected when agent config omits it", async () => {
    mockModules.mockGetAgentConfig.mockReturnValue({ ...defaultAgentConfig });

    await runAgent(fakeCtx(), "test-agent", "do something", { pi: fakePi, model: makeMockModel() });

    expect(session.agent.onPayload).toBeUndefined();
  });

  it("spawn-time maxTokens wins over agent config", async () => {
    const model = makeMockModel({
      id: "llama-3.1-8b",
      name: "Llama 3.1 8B",
      provider: "vllm",
      baseUrl: "http://localhost:8000/v1",
      compat: { maxTokensField: "max_tokens" },
    });

    const finalPayload = await payloadFor(
      model,
      { model: "llama-3.1-8b", messages: [{ role: "user", content: "do something" }], stream: true },
      { spawn: { maxTokens: 2048 } },
    );

    expect(finalPayload.max_tokens).toBe(2048);
  });
});

describe("runAgent — maxTokens: native fields per non-completions API", () => {
  let session: MockSession;

  beforeEach(() => {
    resetMocks();
    fakePi.exec.mockResolvedValue({ code: 0, stdout: "true" });

    session = createMockSession();
    session.getActiveToolNames.mockReturnValue(["read", "bash", "edit"]);
    session.agent = { onPayload: undefined };
    mockModules.mockCreateAgentSession.mockResolvedValue({ session, extensionsResult: {} });
    mockModules.mockGetAgentConfig.mockReturnValue({ ...defaultAgentConfig, maxTokens: 4096 });
  });

  /** Run one spawn and return the provider payload the request hook produces. */
  async function payloadFor(
    model: ReturnType<typeof makeMockModel>,
    payload: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    await runAgent(fakeCtx(), "test-agent", "do something", { pi: fakePi, model });
    return (await session.agent.onPayload!(payload, model)) as Record<string, unknown>;
  }

  it("injects a bedrock cap at nested inferenceConfig.maxTokens", async () => {
    // pi's bedrock-converse-stream receives commandInput; the cap lives at
    // inferenceConfig.maxTokens, so a flat top-level field drops the cap.
    const model = makeMockModel({
      id: "anthropic.claude-sonnet",
      provider: "bedrock",
      api: "bedrock-converse-stream",
      baseUrl: "https://bedrock.us-east-1.amazonaws.com",
    });

    const rawPayload = {
      modelId: "anthropic.claude-sonnet",
      messages: [{ role: "user", content: [{ text: "do something" }] }],
      inferenceConfig: { temperature: 0.5 },
      toolConfig: { tools: [] },
    };
    const finalPayload = await payloadFor(model, rawPayload);

    expect(finalPayload).toEqual({
      ...rawPayload,
      inferenceConfig: { temperature: 0.5, maxTokens: 4096 },
    });
    expect(finalPayload.max_tokens).toBeUndefined();
    expect(finalPayload.maxTokens).toBeUndefined();
  });

  it("injects a google-generative-ai cap at nested config.maxOutputTokens", async () => {
    // pi's google APIs receive params = { model, contents, config }; the cap
    // lives at config.maxOutputTokens.
    const model = makeMockModel({
      id: "gemini-2.5-flash",
      provider: "google",
      api: "google-generative-ai",
      baseUrl: "https://generativelanguage.googleapis.com",
    });

    const rawPayload = {
      model: "gemini-2.5-flash",
      contents: [{ role: "user", parts: [{ text: "do something" }] }],
      config: { systemInstruction: "be brief" },
    };
    const finalPayload = await payloadFor(model, rawPayload);

    expect(finalPayload).toEqual({
      ...rawPayload,
      config: { systemInstruction: "be brief", maxOutputTokens: 4096 },
    });
    expect(finalPayload.max_tokens).toBeUndefined();
    expect(finalPayload.maxOutputTokens).toBeUndefined();
  });

  it("injects a google-vertex cap at the same nested config.maxOutputTokens", async () => {
    const model = makeMockModel({
      id: "gemini-2.5-pro",
      provider: "google-vertex",
      api: "google-vertex",
      baseUrl: "https://us-central1-aiplatform.googleapis.com",
    });

    const finalPayload = await payloadFor(model, { model: "gemini-2.5-pro", contents: [], config: {} });

    expect(finalPayload).toEqual({
      model: "gemini-2.5-pro",
      contents: [],
      config: { maxOutputTokens: 4096 },
    });
    expect(finalPayload.max_tokens).toBeUndefined();
  });

  it("injects a mistral cap at top-level maxTokens", async () => {
    const model = makeMockModel({
      id: "mistral-large",
      provider: "mistral",
      api: "mistral-conversations",
      baseUrl: "https://api.mistral.ai",
    });

    const finalPayload = await payloadFor(model, { agent: "m", messages: [] });

    expect(finalPayload.maxTokens).toBe(4096);
    expect(finalPayload.max_tokens).toBeUndefined();
  });

  it("injects a pi-messages cap at nested options.maxTokens", async () => {
    const model = makeMockModel({
      id: "pi-model",
      provider: "pi",
      api: "pi-messages",
      baseUrl: "https://pi.local",
    });

    const finalPayload = await payloadFor(model, { model: "pi-model", context: [], options: { temperature: 0.7 } });

    expect(finalPayload).toEqual({
      model: "pi-model",
      context: [],
      options: { temperature: 0.7, maxTokens: 4096 },
    });
    expect(finalPayload.max_tokens).toBeUndefined();
  });

  it("injects no cap for openai-codex-responses (pi sends no output-limit field)", async () => {
    const model = makeMockModel({
      id: "gpt-5.5-codex",
      provider: "openai-codex",
      api: "openai-codex-responses",
      baseUrl: "https://chatgpt.com/backend-api",
    });

    const rawPayload = { model: "gpt-5.5-codex", input: [] };
    const finalPayload = await payloadFor(model, rawPayload);

    expect(finalPayload).toEqual(rawPayload);
  });
});
