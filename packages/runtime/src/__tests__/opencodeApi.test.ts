import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  getOpenCodeSession,
  listOpenCodeApiModels,
  listOpenCodeSessionEvents,
  listOpenCodeSessions,
  runOpenCodeApi,
  validateOpenCodeApiConnection,
} from "../adapters/opencode/api.js";
import { OpenCodeRuntimeAdapterError } from "../adapters/opencode/errors.js";
import { validateRuntimeModelEffort } from "../modelEffort.js";
import type { RuntimeRunInput } from "../types.js";
import { resetEnvCache } from "@aif/shared";
import { TEST_USAGE_CONTEXT } from "./helpers/usageContext.js";

function clearProxyEnv() {
  vi.stubEnv("HTTP_PROXY", undefined);
  vi.stubEnv("HTTPS_PROXY", undefined);
  vi.stubEnv("ALL_PROXY", undefined);
  vi.stubEnv("NO_PROXY", undefined);
  vi.stubEnv("http_proxy", undefined);
  vi.stubEnv("https_proxy", undefined);
  vi.stubEnv("all_proxy", undefined);
  vi.stubEnv("no_proxy", undefined);
}

function createRunInput(overrides: Record<string, unknown> = {}) {
  return {
    runtimeId: "opencode",
    providerId: "opencode",
    profileId: "profile-1",
    workflowKind: "implementer",
    prompt: "Implement feature",
    model: "anthropic/claude-sonnet-4",
    options: {},
    usageContext: TEST_USAGE_CONTEXT,
    ...overrides,
  };
}

function jsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

describe("OpenCode API transport", () => {
  const fetchMock = vi.fn();

  function requestInitAt(index: number): RequestInit & { dispatcher?: unknown } {
    return (fetchMock.mock.calls[index] ?? [])[1] as RequestInit & { dispatcher?: unknown };
  }

  beforeEach(() => {
    fetchMock.mockReset();
    vi.stubGlobal("fetch", fetchMock as unknown as typeof fetch);
    vi.unstubAllEnvs();
    clearProxyEnv();
    resetEnvCache();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    resetEnvCache();
  });

  it("creates session, posts message, and returns output without long-running dispatcher by default", async () => {
    fetchMock
      .mockResolvedValueOnce(
        jsonResponse({
          id: "session-1",
          title: "title",
          time: { created: 1710000000, updated: 1710000001 },
          version: { providerID: "anthropic", modelID: "claude-sonnet-4" },
        }),
      )
      .mockResolvedValueOnce(
        jsonResponse({
          info: { id: "message-1", role: "assistant", time: 1710000002 },
          parts: [{ type: "text", text: "Hello from OpenCode" }],
        }),
      );

    const events: unknown[] = [];
    const result = await runOpenCodeApi(
      createRunInput({
        execution: {
          onEvent: (event: unknown) => events.push(event),
        },
      }),
    );

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect((fetchMock.mock.calls[0]?.[0] as string).endsWith("/session")).toBe(true);
    expect((fetchMock.mock.calls[1]?.[0] as string).endsWith("/session/session-1/message")).toBe(
      true,
    );
    expect(requestInitAt(0).dispatcher).toBeUndefined();
    expect(requestInitAt(1).dispatcher).toBeUndefined();

    const postBody = JSON.parse(String((fetchMock.mock.calls[1]?.[1] as RequestInit).body)) as {
      model: { providerID: string; modelID: string };
      parts: Array<{ type: string; text: string }>;
    };
    expect(postBody.model.providerID).toBe("anthropic");
    expect(postBody.model.modelID).toBe("claude-sonnet-4");
    expect(postBody.parts[0]).toEqual({ type: "text", text: "Implement feature" });

    expect(result.outputText).toBe("Hello from OpenCode");
    expect(result.sessionId).toBe("session-1");
    expect(events).toHaveLength(1);
  });

  describe("when the assistant message carries an error", () => {
    const session = () =>
      jsonResponse({ id: "session-1", time: { created: 1710000000, updated: 1710000001 } });
    const message = (error: unknown, text: string) =>
      jsonResponse({
        info: { id: "message-1", role: "assistant", time: 1710000002, ...(error ? { error } : {}) },
        parts: [{ type: "text", text }],
      });
    const providerError = {
      name: "UnknownError",
      data: { message: "Provider sent an error instead of an answer" },
    };

    beforeEach(() => {
      vi.useFakeTimers();
    });
    afterEach(() => {
      vi.useRealTimers();
    });

    it("continues in the same session after a passing error", async () => {
      fetchMock
        .mockResolvedValueOnce(session())
        .mockResolvedValueOnce(message(providerError, "partial work"))
        .mockResolvedValueOnce(message(null, "finished"));

      const run = runOpenCodeApi(createRunInput());
      await vi.runAllTimersAsync();
      const result = await run;

      expect(result.outputText).toBe("finished");
      expect(result.sessionId).toBe("session-1");
      expect(fetchMock).toHaveBeenCalledTimes(3);
      const [url, init] = fetchMock.mock.calls[2] as [string, RequestInit];
      expect(String(url)).toContain("/session/session-1/message");
      const sent = JSON.parse(String(init.body)) as { parts: Array<{ text: string }> };
      expect(sent.parts[0].text).toMatch(/continue/i);
    });

    it("fails the run when the error does not pass", async () => {
      fetchMock.mockResolvedValueOnce(session());
      for (let i = 0; i < 4; i++) fetchMock.mockResolvedValueOnce(message(providerError, ""));

      const run = expect(runOpenCodeApi(createRunInput())).rejects.toThrow(
        /error instead of an answer/,
      );
      await vi.runAllTimersAsync();
      await run;
      expect(fetchMock).toHaveBeenCalledTimes(5);
    });

    it.each([
      ["aborted runs", { name: "MessageAbortedError", data: { message: "Aborted" } }],
      ["rejected logins", { name: "APIError", data: { message: "401 unauthorized" } }],
    ])("does not continue after %s", async (_label, error) => {
      fetchMock.mockResolvedValueOnce(session()).mockResolvedValueOnce(message(error, ""));

      const run = expect(runOpenCodeApi(createRunInput())).rejects.toThrow();
      await vi.runAllTimersAsync();
      await run;
      expect(fetchMock).toHaveBeenCalledTimes(2);
    });
  });

  describe("when OpenCode compacts the session after the answer", () => {
    const VERDICT = "## Report\n\n```aif-gate-result\n{}\n```";
    const session = () => jsonResponse({ id: "session-1" });
    const last = (text: string, parentID = "continue-1") => ({
      info: { id: "answer-2", role: "assistant", parentID, finish: "stop" },
      parts: [{ type: "text", text }],
    });
    // Order and markers as OpenCode 1.19.6 stored them on 2026-12-31.
    const history = (finish: string, final: unknown) => [
      { info: { id: "user-1", role: "user" }, parts: [{ type: "text", text: "/aif-verify" }] },
      {
        info: { id: "answer-1", role: "assistant", parentID: "user-1", finish },
        parts: [{ type: "text", text: VERDICT }],
      },
      { info: { id: "compact-1", role: "user" }, parts: [{ type: "compaction", auto: true }] },
      {
        info: {
          id: "summary-1",
          role: "assistant",
          parentID: "compact-1",
          summary: true,
          finish: "stop",
        },
        parts: [{ type: "text", text: "## Objective" }],
      },
      {
        info: { id: "continue-1", role: "user" },
        parts: [
          {
            type: "text",
            text: "Continue if you have next steps",
            synthetic: true,
            metadata: { compaction_continue: true },
          },
        ],
      },
      final,
    ];

    it("keeps the finished answer in front of the automatic continuation", async () => {
      const final = last("Verification is done.");
      fetchMock
        .mockResolvedValueOnce(session())
        .mockResolvedValueOnce(jsonResponse(final))
        .mockResolvedValueOnce(jsonResponse(history("stop", final)));

      const result = await runOpenCodeApi(createRunInput());

      expect(result.outputText).toBe(`${VERDICT}\n\nVerification is done.`);
    });

    it("does not count an answer that was still in progress", async () => {
      const final = last("Verification is done.");
      fetchMock
        .mockResolvedValueOnce(session())
        .mockResolvedValueOnce(jsonResponse(final))
        .mockResolvedValueOnce(jsonResponse(history("tool-calls", final)));

      const result = await runOpenCodeApi(createRunInput());

      expect(result.outputText).toBe("Verification is done.");
    });

    it("leaves a normal answer alone", async () => {
      const final = last("finished", "user-1");
      fetchMock
        .mockResolvedValueOnce(session())
        .mockResolvedValueOnce(jsonResponse(final))
        .mockResolvedValueOnce(jsonResponse(history("stop", final).slice(0, 1).concat(final)));

      const result = await runOpenCodeApi(createRunInput());

      expect(result.outputText).toBe("finished");
    });

    it("still returns the last answer when the history cannot be read", async () => {
      fetchMock
        .mockResolvedValueOnce(session())
        .mockResolvedValueOnce(jsonResponse(last("finished")))
        .mockResolvedValueOnce(jsonResponse({ error: "gone" }, 500));

      const result = await runOpenCodeApi(createRunInput());

      expect(result.outputText).toBe("finished");
    });
  });

  describe("when the model repeats itself", () => {
    const MINUTE = 60_000;
    const step = (command: string, output: string) => ({
      info: { role: "assistant" },
      parts: [
        { type: "text", text: "Let me look again" },
        { type: "tool", tool: "bash", state: { status: "completed", input: { command }, output } },
      ],
    });

    /** Fake server: the run answers after ten minutes, or at once when it is aborted. */
    function serve(steps: () => unknown[]) {
      const aborts: string[] = [];
      let answer: (response: Response) => void = () => {};
      fetchMock.mockImplementation(async (url: string, init: RequestInit) => {
        if (init.method === "GET") return jsonResponse(steps());
        if (url.endsWith("/session")) return jsonResponse({ id: "session-1" });
        if (url.endsWith("/session/session-1/abort")) {
          aborts.push(url);
          const error = { name: "MessageAbortedError", data: { message: "Aborted" } };
          answer(jsonResponse({ info: { role: "assistant", error }, parts: [] }));
          return jsonResponse(true);
        }
        return new Promise<Response>((resolve) => {
          answer = resolve;
          setTimeout(
            () =>
              resolve(
                jsonResponse({
                  info: { role: "assistant" },
                  parts: [{ type: "text", text: "finished" }],
                }),
              ),
            10 * MINUTE,
          );
        });
      });
      return aborts;
    }

    beforeEach(() => {
      vi.useFakeTimers();
    });
    afterEach(() => {
      vi.useRealTimers();
    });

    it("aborts the session and fails the run, also with a few other calls in between", async () => {
      const same = Array.from({ length: 9 }, () => step("tail server.js", "same text"));
      const aborts = serve(() => [step("ls", "a"), ...same, step("git diff", "b"), same[0]]);

      const run = expect(runOpenCodeApi(createRunInput())).rejects.toThrow(/repeated the same/i);
      await vi.advanceTimersByTimeAsync(11 * MINUTE);
      await run;
      expect(aborts).toHaveLength(1);
    });

    it("also counts calls that are refused every time", async () => {
      const refused = {
        info: { role: "assistant" },
        parts: [
          {
            type: "tool",
            tool: "bash",
            state: { status: "error", input: { command: "npm install" }, error: "not allowed" },
          },
        ],
      };
      const aborts = serve(() => Array.from({ length: 8 }, () => refused));

      const run = expect(runOpenCodeApi(createRunInput())).rejects.toThrow(/repeated the same/i);
      await vi.advanceTimersByTimeAsync(11 * MINUTE);
      await run;
      expect(aborts).toHaveLength(1);
    });

    it.each([
      [
        "the output changes",
        () => Array.from({ length: 12 }, (_, i) => step("npm test", `run ${i}`)),
      ],
      [
        "the calls differ",
        () => Array.from({ length: 12 }, (_, i) => step(`cat file-${i}`, "same text")),
      ],
      ["there are few steps", () => Array.from({ length: 7 }, () => step("ls", "a"))],
      ["the check itself fails", () => ({ unexpected: true }) as unknown as unknown[]],
    ])("lets the run finish when %s", async (_label, steps) => {
      const aborts = serve(steps);

      const run = runOpenCodeApi(createRunInput());
      await vi.advanceTimersByTimeAsync(11 * MINUTE);
      expect((await run).outputText).toBe("finished");
      expect(aborts).toHaveLength(0);
    });

    it("stops looking once the run is over", async () => {
      serve(() => []);
      const run = runOpenCodeApi(createRunInput());
      await vi.advanceTimersByTimeAsync(11 * MINUTE);
      await run;
      const calls = fetchMock.mock.calls.length;
      await vi.advanceTimersByTimeAsync(10 * MINUTE);
      expect(fetchMock).toHaveBeenCalledTimes(calls);
    });
  });

  describe("when the prompt starts with a skill command", () => {
    const session = () =>
      jsonResponse({ id: "session-1", time: { created: 1710000000, updated: 1710000001 } });
    const answer = () =>
      jsonResponse({
        info: { id: "message-1", role: "assistant", time: 1710000002 },
        parts: [{ type: "text", text: "ok" }],
      });
    const sentBody = (call: number) =>
      JSON.parse(String((fetchMock.mock.calls[call] as [string, RequestInit])[1].body)) as {
        system?: string;
        parts: Array<{ text: string }>;
      };

    it("sends the skill instructions as system text, before the caller's own", async () => {
      fetchMock
        .mockResolvedValueOnce(session())
        .mockResolvedValueOnce(
          jsonResponse([
            { name: "aif-plan", location: "/p/skills/aif-plan/SKILL.md", content: "PLAN STEPS" },
            {
              name: "aif-verify",
              location: "/p/skills/aif-verify/SKILL.md",
              content: "CHECK STEPS",
            },
          ]),
        )
        .mockResolvedValueOnce(answer());

      await runOpenCodeApi(
        createRunInput({
          prompt: "/aif-verify\n\nTask title: T",
          execution: { systemPromptAppend: "ROLE" },
        }),
      );

      expect(String(fetchMock.mock.calls[1]?.[0])).toContain("/skill");
      const body = sentBody(2);
      expect(body.system).toMatch(/\/p\/skills\/aif-verify[\s\S]*CHECK STEPS[\s\S]*ROLE/);
      expect(body.system).not.toContain("PLAN STEPS");
      expect(body.parts[0].text).toBe("/aif-verify\n\nTask title: T");
    });

    it("runs without the instructions when the skill is unknown or the list is unavailable", async () => {
      fetchMock
        .mockResolvedValueOnce(session())
        .mockResolvedValueOnce(jsonResponse([]))
        .mockResolvedValueOnce(answer())
        .mockResolvedValueOnce(session())
        .mockResolvedValueOnce(new Response("nope", { status: 500 }))
        .mockResolvedValueOnce(answer());

      await runOpenCodeApi(createRunInput({ prompt: "/aif-plan fast" }));
      await runOpenCodeApi(createRunInput({ prompt: "/aif-plan fast" }));

      expect(sentBody(2).system ?? "").not.toContain("skill");
      expect(sentBody(5).parts[0].text).toBe("/aif-plan fast");
    });
  });

  it("passes provider-advertised reasoning effort in the session message", async () => {
    fetchMock
      .mockResolvedValueOnce(
        jsonResponse({
          id: "session-effort",
          time: { created: 1710000000, updated: 1710000001 },
        }),
      )
      .mockResolvedValueOnce(
        jsonResponse({
          info: { id: "message-effort", role: "assistant", time: 1710000002 },
          parts: [{ type: "text", text: "ok" }],
        }),
      );

    const validation = validateRuntimeModelEffort(
      createRunInput({ options: { reasoningEffort: " Max " } }) as RuntimeRunInput,
      [
        {
          id: "anthropic/claude-sonnet-4",
          metadata: {
            supportsEffort: true,
            supportedEffortLevels: ["max"],
          },
        },
      ],
    );
    await runOpenCodeApi(validation.input);

    const postBody = JSON.parse(String((fetchMock.mock.calls[1]?.[1] as RequestInit).body)) as {
      reasoningEffort?: string;
    };
    expect(postBody.reasoningEffort).toBe("max");
  });

  it("does not pass a stale reasoning effort in the session message", async () => {
    fetchMock
      .mockResolvedValueOnce(
        jsonResponse({
          id: "session-effort",
          time: { created: 1710000000, updated: 1710000001 },
        }),
      )
      .mockResolvedValueOnce(
        jsonResponse({
          info: { id: "message-effort", role: "assistant", time: 1710000002 },
          parts: [{ type: "text", text: "ok" }],
        }),
      );

    await runOpenCodeApi(createRunInput({ options: { reasoningEffort: "bogus" } }));

    const postBody = JSON.parse(String((fetchMock.mock.calls[1]?.[1] as RequestInit).body)) as {
      reasoningEffort?: string;
    };
    expect(postBody.reasoningEffort).toBeUndefined();
  });

  it("uses long-running dispatcher for session messages when feature flag is enabled", async () => {
    vi.stubEnv("AIF_RUNTIME_OPENCODE_LONG_RUNNING_DISPATCHER_ENABLED", "true");
    resetEnvCache();
    fetchMock
      .mockResolvedValueOnce(
        jsonResponse({
          id: "session-flag",
          time: { created: 1710000000, updated: 1710000001 },
        }),
      )
      .mockResolvedValueOnce(
        jsonResponse({
          info: { id: "message-flag", role: "assistant", time: 1710000002 },
          parts: [{ type: "text", text: "flagged" }],
        }),
      );

    await runOpenCodeApi(createRunInput());

    expect(requestInitAt(0).dispatcher).toBeUndefined();
    expect(requestInitAt(1).dispatcher).toBeDefined();
  });

  it("uses proxy dispatcher for all API requests when proxy env is set", async () => {
    vi.stubEnv("ALL_PROXY", "socks5://proxy.example:1080");
    fetchMock
      .mockResolvedValueOnce(
        jsonResponse({
          id: "session-proxy",
          time: { created: 1710000000, updated: 1710000001 },
        }),
      )
      .mockResolvedValueOnce(
        jsonResponse({
          info: { id: "message-proxy", role: "assistant", time: 1710000002 },
          parts: [{ type: "text", text: "proxied" }],
        }),
      );

    await runOpenCodeApi(createRunInput());

    expect(requestInitAt(0).dispatcher).toBeDefined();
    expect(requestInitAt(1).dispatcher).toBeDefined();
  });

  it("keeps long-running dispatcher settings when session messages use a proxy", async () => {
    vi.stubEnv("AIF_RUNTIME_OPENCODE_LONG_RUNNING_DISPATCHER_ENABLED", "true");
    vi.stubEnv("ALL_PROXY", "http://proxy.example:8080");
    resetEnvCache();
    fetchMock
      .mockResolvedValueOnce(
        jsonResponse({
          id: "session-proxy-flag",
          time: { created: 1710000000, updated: 1710000001 },
        }),
      )
      .mockResolvedValueOnce(
        jsonResponse({
          info: { id: "message-proxy-flag", role: "assistant", time: 1710000002 },
          parts: [{ type: "text", text: "proxied and flagged" }],
        }),
      );

    await runOpenCodeApi(createRunInput());

    expect(requestInitAt(0).dispatcher).toBeDefined();
    expect(requestInitAt(1).dispatcher).toBeDefined();
    expect(requestInitAt(1).dispatcher).not.toBe(requestInitAt(0).dispatcher);
  });

  it("uses existing session when sessionId is provided", async () => {
    fetchMock
      .mockResolvedValueOnce(
        jsonResponse({
          id: "session-existing",
          title: "Existing",
          time: { created: 1710000000, updated: 1710000001 },
        }),
      )
      .mockResolvedValueOnce(
        jsonResponse({
          info: { id: "message-2", role: "assistant", time: 1710000002 },
          parts: [{ type: "text", text: "ok" }],
        }),
      );

    const result = await runOpenCodeApi(
      createRunInput({
        sessionId: "session-existing",
        options: {
          baseUrl: "http://127.0.0.1:60661",
        },
      }),
    );

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls[0]?.[0]).toBe("http://127.0.0.1:60661/session/session-existing");
    expect((fetchMock.mock.calls[0]?.[0] as string).endsWith("/session/session-existing")).toBe(
      true,
    );
    expect(result.sessionId).toBe("session-existing");
  });

  it("creates a new session when provided sessionId does not exist", async () => {
    fetchMock
      .mockResolvedValueOnce(new Response("not found", { status: 404 }))
      .mockResolvedValueOnce(
        jsonResponse({
          id: "session-new",
          title: "New",
          time: { created: 1710000100, updated: 1710000101 },
        }),
      )
      .mockResolvedValueOnce(
        jsonResponse({
          info: { id: "message-3", role: "assistant", time: 1710000102 },
          parts: [{ type: "text", text: "created from fallback" }],
        }),
      );

    const result = await runOpenCodeApi(
      createRunInput({
        sessionId: "missing-session",
      }),
    );

    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect((fetchMock.mock.calls[1]?.[0] as string).endsWith("/session")).toBe(true);
    expect(result.sessionId).toBe("session-new");
  });

  it("sends the task project root as x-opencode-directory on every request", async () => {
    fetchMock
      .mockResolvedValueOnce(
        jsonResponse({ id: "session-1", title: "t", time: { created: 1, updated: 1 } }),
      )
      .mockResolvedValueOnce(
        jsonResponse({
          info: { id: "m", role: "assistant", time: 2 },
          parts: [{ type: "text", text: "ok" }],
        }),
      );

    await runOpenCodeApi(createRunInput({ projectRoot: "/projects/shop-list" }));

    expect(fetchMock).toHaveBeenCalledTimes(2);
    for (const call of fetchMock.mock.calls) {
      const headers = new Headers((call[1] as RequestInit).headers);
      expect(headers.get("x-opencode-directory")).toBe("/projects/shop-list");
    }
  });

  it("keeps an explicit x-opencode-directory header from the profile", async () => {
    fetchMock
      .mockResolvedValueOnce(
        jsonResponse({ id: "session-1", title: "t", time: { created: 1, updated: 1 } }),
      )
      .mockResolvedValueOnce(
        jsonResponse({
          info: { id: "m", role: "assistant", time: 2 },
          parts: [{ type: "text", text: "ok" }],
        }),
      );

    await runOpenCodeApi(
      createRunInput({
        projectRoot: "/projects/a",
        headers: { "x-opencode-directory": "/override" },
      }),
    );

    const headers = new Headers((fetchMock.mock.calls[0]?.[1] as RequestInit).headers);
    expect(headers.get("x-opencode-directory")).toBe("/override");
  });

  it("adds basic auth header when server password is configured", async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ healthy: true, version: "0.1.0" }));

    const result = await validateOpenCodeApiConnection({
      runtimeId: "opencode",
      options: {
        serverUsername: "opencode",
        serverPassword: "secret",
      },
    });

    expect(result.ok).toBe(true);
    const headers = new Headers((fetchMock.mock.calls[0]?.[1] as RequestInit).headers);
    expect(headers.get("authorization")?.startsWith("Basic ")).toBe(true);
  });

  it("returns not ok when health endpoint reports unhealthy", async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ healthy: false, version: "0.1.0" }));

    const result = await validateOpenCodeApiConnection({
      runtimeId: "opencode",
      options: {},
    });

    expect(result.ok).toBe(false);
  });

  it("lists models from /config/providers", async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse({
        providers: [
          {
            id: "anthropic",
            models: [{ id: "claude-sonnet-4", name: "Claude Sonnet 4" }, "claude-haiku-3-5"],
          },
        ],
      }),
    );

    const models = await listOpenCodeApiModels({ runtimeId: "opencode" });

    expect(models).toHaveLength(2);
    expect(models[0].id).toBe("anthropic/claude-sonnet-4");
    expect(models[1].id).toBe("anthropic/claude-haiku-3-5");
  });

  it("maps OpenCode model variants to supported effort levels", async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse({
        providers: [
          {
            id: "openai",
            models: {
              "gpt-current": {
                name: "GPT Current",
                capabilities: { reasoning: true },
                variants: {
                  low: { reasoningEffort: "low" },
                  max: { reasoningEffort: "max" },
                  duplicate: { reasoningEffort: " low " },
                  empty: { reasoningEffort: "" },
                  disabled: { reasoningEffort: "ultra", disabled: true },
                },
              },
            },
          },
        ],
      }),
    );

    const models = await listOpenCodeApiModels({ runtimeId: "opencode" });

    expect(models).toEqual([
      {
        id: "openai/gpt-current",
        label: "GPT Current",
        supportsStreaming: true,
        metadata: {
          providerID: "openai",
          modelID: "gpt-current",
          supportsEffort: true,
          supportedEffortLevels: ["low", "max"],
        },
      },
    ]);
  });

  it("lists sessions and maps fields", async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse([
        {
          id: "session-1",
          title: "Session One",
          time: { created: 1710000000, updated: 1710001111 },
          version: { providerID: "anthropic", modelID: "claude-sonnet-4" },
        },
      ]),
    );

    const sessions = await listOpenCodeSessions({ runtimeId: "opencode", profileId: "p1" });

    expect(sessions).toHaveLength(1);
    expect(sessions[0].id).toBe("session-1");
    expect(sessions[0].model).toBe("claude-sonnet-4");
    expect(sessions[0].providerId).toBe("anthropic");
  });

  it("respects list session limit", async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse([
        { id: "s1", time: { created: 1710000000, updated: 1710000000 } },
        { id: "s2", time: { created: 1710000001, updated: 1710000001 } },
      ]),
    );

    const sessions = await listOpenCodeSessions({
      runtimeId: "opencode",
      profileId: "p1",
      limit: 1,
    });

    expect(sessions).toHaveLength(1);
    expect(sessions[0].id).toBe("s1");
  });

  it("returns null on get session 404", async () => {
    fetchMock.mockResolvedValueOnce(new Response("not found", { status: 404 }));

    const session = await getOpenCodeSession({ runtimeId: "opencode", sessionId: "missing" });

    expect(session).toBeNull();
  });

  it("maps session events from message list", async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse([
        {
          info: { id: "m1", role: "user", time: 1710000000 },
          parts: [{ type: "text", text: "User message" }],
        },
        {
          info: { id: "m2", role: "assistant", time: 1710000001 },
          parts: [{ type: "text", text: "Assistant response" }],
        },
      ]),
    );

    const events = await listOpenCodeSessionEvents({
      runtimeId: "opencode",
      sessionId: "session-1",
      limit: 20,
    });

    expect(events).toHaveLength(2);
    expect(events[0].message).toBe("User message");
    expect(events[1].message).toBe("Assistant response");
  });

  it("skips empty session event parts", async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse([
        {
          info: { id: "m-empty", role: "assistant", time: 1710000000 },
          parts: [{ type: "tool_use", content: "" }],
        },
      ]),
    );

    const events = await listOpenCodeSessionEvents({
      runtimeId: "opencode",
      sessionId: "session-1",
    });

    expect(events).toHaveLength(0);
  });

  it("includes outputFormat and appended system prompt when provided", async () => {
    fetchMock
      .mockResolvedValueOnce(
        jsonResponse({
          id: "session-2",
          time: { created: 1710000000, updated: 1710000001 },
        }),
      )
      .mockResolvedValueOnce(
        jsonResponse({
          info: { id: "message-4", role: "assistant", time: 1710000002 },
          parts: [{ type: "text", text: '{"ok":true}' }],
        }),
      );

    await runOpenCodeApi(
      createRunInput({
        model: "gpt-5.4",
        systemPrompt: "base system",
        options: { defaultProviderID: "openai" },
        execution: {
          systemPromptAppend: "extra instructions",
          outputSchema: { type: "object", properties: { ok: { type: "boolean" } } },
        },
      }),
    );

    const postBody = JSON.parse(String((fetchMock.mock.calls[1]?.[1] as RequestInit).body)) as {
      model: { providerID: string; modelID: string };
      outputFormat: { type: string };
      system: string;
    };

    expect(postBody.model.providerID).toBe("openai");
    expect(postBody.model.modelID).toBe("gpt-5.4");
    expect(postBody.outputFormat.type).toBe("json_schema");
    expect(postBody.system).toContain("base system");
    expect(postBody.system).toContain("extra instructions");
  });

  it("throws classified error on run failure", async () => {
    fetchMock.mockResolvedValueOnce(new Response("Unauthorized", { status: 401 }));

    await expect(runOpenCodeApi(createRunInput())).rejects.toBeInstanceOf(
      OpenCodeRuntimeAdapterError,
    );
  });

  it("redacts raw provider secrets from run failure responses", async () => {
    fetchMock.mockResolvedValueOnce(
      new Response('{"error":"Bearer SECRET sk-SECRET"}', { status: 500 }),
    );

    try {
      await runOpenCodeApi(createRunInput());
    } catch (error) {
      expect(error).toMatchObject({
        message: expect.stringContaining("[REDACTED]"),
      });
      expect(String(error)).not.toContain("SECRET");
      return;
    }

    throw new Error("Expected runOpenCodeApi to throw");
  });

  it("keeps full model tail when model id contains multiple slashes", async () => {
    fetchMock
      .mockResolvedValueOnce(
        jsonResponse({
          id: "session-3",
          time: { created: 1710000000, updated: 1710000001 },
        }),
      )
      .mockResolvedValueOnce(
        jsonResponse({
          info: { id: "message-5", role: "assistant", time: 1710000002 },
          parts: [{ type: "text", text: "ok" }],
        }),
      );

    await runOpenCodeApi(
      createRunInput({
        model: "openrouter/anthropic/claude-sonnet-4.6",
      }),
    );

    const postBody = JSON.parse(String((fetchMock.mock.calls[1]?.[1] as RequestInit).body)) as {
      model: { providerID: string; modelID: string };
    };

    expect(postBody.model.providerID).toBe("openrouter");
    expect(postBody.model.modelID).toBe("anthropic/claude-sonnet-4.6");
  });
});
