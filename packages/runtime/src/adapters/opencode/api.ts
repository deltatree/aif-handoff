import type {
  RuntimeConnectionValidationInput,
  RuntimeConnectionValidationResult,
  RuntimeEvent,
  RuntimeModel,
  RuntimeModelListInput,
  RuntimeRunInput,
  RuntimeRunResult,
  RuntimeSession,
  RuntimeSessionEventsInput,
  RuntimeSessionGetInput,
  RuntimeSessionListInput,
} from "../../types.js";
import { getEnv, redactProviderText } from "@aif/shared";
import { Agent, type Dispatcher } from "undici";
import { resolveProxyDispatcher } from "../../proxyEnv.js";
import {
  normalizeModelEffortLevels,
  OPENCODE_MODEL_EFFORT_LEVELS,
  resolveModelEffortOption,
} from "../../modelEffort.js";
import { classifyOpenCodeRuntimeError, OpenCodeRuntimeAdapterError } from "./errors.js";

export interface OpenCodeApiLogger {
  debug?(context: Record<string, unknown>, message: string): void;
  info?(context: Record<string, unknown>, message: string): void;
  warn?(context: Record<string, unknown>, message: string): void;
  error?(context: Record<string, unknown>, message: string): void;
}

const DEFAULT_BASE_URL = "http://127.0.0.1:4096";
const DEFAULT_SERVER_USERNAME = "opencode";
const SENSITIVE_OPTION_KEYS = new Set([
  "apiKey",
  "apikey",
  "api_key",
  "secret",
  "password",
  "serverPassword",
]);

interface OpenCodeSessionResponse {
  id: string;
  title?: string;
  time?: {
    created?: number;
    updated?: number;
  };
  version?: {
    modelID?: string;
    providerID?: string;
  };
  [key: string]: unknown;
}

interface RequestInitWithDispatcher extends RequestInit {
  dispatcher?: Dispatcher;
}

let longRunningOpenCodeDispatcher: Dispatcher | null = null;

function getLongRunningOpenCodeDispatcher(): Dispatcher {
  longRunningOpenCodeDispatcher ??= new Agent({
    bodyTimeout: 0,
    headersTimeout: 0,
  });
  return longRunningOpenCodeDispatcher;
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function readString(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

function toIso(value: unknown): string {
  if (typeof value === "number") {
    const ms = value > 9_999_999_999 ? value : value * 1000;
    const date = new Date(ms);
    if (!Number.isNaN(date.getTime())) return date.toISOString();
  }
  if (typeof value === "string") {
    const date = new Date(value);
    if (!Number.isNaN(date.getTime())) return date.toISOString();
  }
  return new Date().toISOString();
}

function stripSensitiveOptions(
  options: Record<string, unknown> | undefined,
): Record<string, unknown> | undefined {
  if (!options) return options;
  const cleaned: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(options)) {
    if (!SENSITIVE_OPTION_KEYS.has(key)) {
      cleaned[key] = value;
    }
  }
  return cleaned;
}

function safeProviderErrorMessage(rawText: string, fallbackMessage: string): string {
  const trimmed = rawText.trim();
  return trimmed.length > 0 ? redactProviderText(trimmed) : fallbackMessage;
}

function resolveBaseUrl(
  input: RuntimeRunInput | RuntimeConnectionValidationInput | RuntimeModelListInput,
): string {
  const options = asRecord((input as RuntimeRunInput).options);
  const baseUrl =
    readString(options.baseUrl) ?? readString(process.env.OPENCODE_BASE_URL) ?? DEFAULT_BASE_URL;
  return baseUrl.replace(/\/+$/, "");
}

function resolveServerUsername(
  input: RuntimeRunInput | RuntimeConnectionValidationInput | RuntimeModelListInput,
): string {
  const options = asRecord((input as RuntimeRunInput).options);
  return (
    readString(options.serverUsername) ??
    readString(process.env.OPENCODE_SERVER_USERNAME) ??
    DEFAULT_SERVER_USERNAME
  );
}

function resolveServerPassword(
  input: RuntimeRunInput | RuntimeConnectionValidationInput | RuntimeModelListInput,
): string | null {
  const options = asRecord((input as RuntimeRunInput).options);
  return readString(options.serverPassword) ?? readString(process.env.OPENCODE_SERVER_PASSWORD);
}

function resolveBearerToken(
  input: RuntimeRunInput | RuntimeConnectionValidationInput | RuntimeModelListInput,
): string | null {
  const options = asRecord((input as RuntimeRunInput).options);
  return readString(options.apiKey) ?? readString(options.bearerToken);
}

function resolveRequestTimeoutMs(
  input: RuntimeRunInput | RuntimeConnectionValidationInput,
): number {
  const options = asRecord(input.options);
  const raw = options.timeoutMs;
  if (typeof raw === "number" && Number.isFinite(raw) && raw > 0) {
    return Math.floor(raw);
  }
  if ("execution" in input) {
    const exec = (input as RuntimeRunInput).execution;
    if (
      typeof exec?.runTimeoutMs === "number" &&
      Number.isFinite(exec.runTimeoutMs) &&
      exec.runTimeoutMs > 0
    ) {
      return Math.floor(exec.runTimeoutMs);
    }
  }
  return 30_000;
}

function mergeHeaderMaps(
  input: RuntimeRunInput | RuntimeConnectionValidationInput | RuntimeModelListInput,
): Record<string, string> {
  const merged: Record<string, string> = {};
  const optionsHeaders = asRecord(asRecord((input as RuntimeRunInput).options).headers);
  for (const [key, value] of Object.entries(optionsHeaders)) {
    if (typeof value === "string") merged[key] = value;
  }

  if ("headers" in input && input.headers) {
    for (const [key, value] of Object.entries(input.headers)) {
      if (typeof value === "string") merged[key] = value;
    }
  }

  return merged;
}

function buildHeaders(
  input: RuntimeRunInput | RuntimeConnectionValidationInput | RuntimeModelListInput,
): Headers {
  const headers = new Headers({ "Content-Type": "application/json" });

  const password = resolveServerPassword(input);
  if (password) {
    const username = resolveServerUsername(input);
    const encoded = Buffer.from(`${username}:${password}`, "utf8").toString("base64");
    headers.set("Authorization", `Basic ${encoded}`);
  }

  const bearer = resolveBearerToken(input);
  if (bearer) {
    headers.set("Authorization", `Bearer ${bearer}`);
  }

  // One `opencode serve` can host many projects: OpenCode resolves the working directory per request
  // from this header. Without it every task would run in the server's start directory.
  // An explicit header from the profile still wins (set below).
  const projectRoot = "projectRoot" in input ? input.projectRoot : undefined;
  if (typeof projectRoot === "string" && projectRoot.trim()) {
    headers.set("x-opencode-directory", projectRoot);
  }

  const mergedHeaders = mergeHeaderMaps(input);
  for (const [key, value] of Object.entries(mergedHeaders)) {
    headers.set(key, value);
  }

  return headers;
}

function parseModelSelection(input: RuntimeRunInput): { providerID?: string; modelID?: string } {
  const model = readString(input.model);
  if (!model) return {};

  if (model.includes("/")) {
    const delimiter = model.indexOf("/");
    const providerID = model.slice(0, delimiter).trim();
    const modelID = model.slice(delimiter + 1).trim();
    if (providerID && modelID) {
      return { providerID, modelID };
    }
  }

  const options = asRecord(input.options);
  const providerID =
    readString(options.providerID) ??
    readString(options.defaultProviderID) ??
    readString(process.env.OPENCODE_PROVIDER_ID);

  return {
    providerID: providerID ?? undefined,
    modelID: model,
  };
}

function readAssistantError(info: unknown): string | null {
  const error = asRecord(asRecord(info).error);
  if (Object.keys(error).length === 0) return null;
  const data = asRecord(error.data);
  const name = readString(error.name) ?? "OpenCodeError";
  const message =
    readString(data.message) ?? readString(error.message) ?? "assistant message failed";
  return `${name}: ${message}`;
}

function extractTextFromParts(parts: unknown[]): string {
  const texts: string[] = [];
  for (const part of parts) {
    const record = asRecord(part);
    const type = readString(record.type);
    if (type && type !== "text") continue;
    const text = readString(record.text) ?? readString(record.content);
    if (text) texts.push(text);
  }
  return texts.join("\n\n").trim();
}

function mapSession(
  session: OpenCodeSessionResponse,
  profileId: string | null | undefined,
  runtimeId: string,
  providerId: string,
): RuntimeSession {
  const modelID = readString(asRecord(session.version).modelID);
  const provider = readString(asRecord(session.version).providerID) ?? providerId;

  return {
    id: session.id,
    runtimeId,
    providerId: provider,
    profileId: profileId ?? null,
    model: modelID ?? null,
    title: readString(session.title),
    createdAt: toIso(asRecord(session.time).created),
    updatedAt: toIso(asRecord(session.time).updated),
    metadata: { raw: session },
  };
}

// A provider error in the middle of an answer passes within seconds, but failing the run throws
// away everything the session has done. Continue the session a few times before giving up.
const MAX_SESSION_CONTINUATIONS = 3;
const CONTINUE_DELAY_MS = 5_000;
const CONTINUE_RATE_LIMIT_DELAY_MS = 90_000;
const CONTINUE_PROMPT =
  "Your last answer was cut off by a provider error. Continue exactly where you stopped. " +
  "Check the current state of the files first and do not repeat work that is already done.";
const FINAL_ERROR_CATEGORIES: ReadonlySet<string> = new Set([
  "auth",
  "permission",
  "model_not_found",
  "context_length",
  "content_filter",
]);

function canContinueAfter(messageError: string, category: string): boolean {
  return !messageError.startsWith("MessageAbortedError") && !FINAL_ERROR_CATEGORIES.has(category);
}

// Under load the gateway shortens old tool outputs. The model then forgets what it has read and may
// ask for the same thing until the stage times out. A fresh session gets out of that, waiting does not.
const REPEAT_CHECK_INTERVAL_MS = 60_000;
const REPEAT_WINDOW = 12;
const REPEAT_LIMIT = 8;

/** The tool call that fills most of the recent steps with identical input and output, if any. */
function findRepeatedToolCall(messages: unknown): string | null {
  const calls = (Array.isArray(messages) ? messages : [])
    .flatMap((message) => {
      const parts = asRecord(message).parts;
      return Array.isArray(parts) ? parts.map(asRecord) : [];
    })
    .filter(
      (part) =>
        part.type === "tool" &&
        ["completed", "error"].includes(String(asRecord(part.state).status)),
    )
    .slice(-REPEAT_WINDOW);
  const counts = new Map<string, number>();
  for (const call of calls) {
    const state = asRecord(call.state);
    const key = JSON.stringify([call.tool, state.input, state.output, state.error]);
    const count = (counts.get(key) ?? 0) + 1;
    if (count >= REPEAT_LIMIT) return readString(call.tool) ?? "unknown";
    counts.set(key, count);
  }
  return null;
}

/** Runs `work` and aborts the session when the model only repeats itself. */
async function abortWhenRepeating<T>(
  input: RuntimeRunInput,
  sessionId: string,
  logger: OpenCodeApiLogger | undefined,
  work: () => Promise<T>,
): Promise<T> {
  const sessionPath = `/session/${encodeURIComponent(sessionId)}`;
  let repeatedTool: string | null = null;
  let checking = false;

  const check = async () => {
    if (checking || repeatedTool) return;
    checking = true;
    try {
      const messages = await requestJson<unknown>(input, {
        method: "GET",
        path: `${sessionPath}/message?limit=${REPEAT_WINDOW * 2}`,
        timeoutMs: 30_000,
      });
      const tool = findRepeatedToolCall(messages);
      if (!tool) return;
      // Set before the request: the aborted run may answer before the abort call does.
      repeatedTool = tool;
      logger?.warn?.({ sessionId, tool }, "OpenCode model repeats the same call, aborting the run");
      await requestJson<unknown>(input, {
        method: "POST",
        path: `${sessionPath}/abort`,
        timeoutMs: 30_000,
      });
    } catch (error) {
      repeatedTool = null;
      // The check is only a safety net: the run goes on and the next check tries again.
      logger?.warn?.(
        { sessionId, error: error instanceof Error ? error.message : String(error) },
        "OpenCode run could not be checked for repeated calls",
      );
    } finally {
      checking = false;
    }
  };

  const timer = setInterval(() => void check(), REPEAT_CHECK_INTERVAL_MS);
  try {
    const result = await work();
    if (repeatedTool) throw repeatedCallError(repeatedTool);
    return result;
  } finally {
    clearInterval(timer);
  }
}

function repeatedCallError(tool: string): OpenCodeRuntimeAdapterError {
  return classifyOpenCodeRuntimeError(
    new Error(`The model repeated the same ${tool} call without progress; the run was aborted`),
  );
}

/**
 * OpenCode may compact a session right after the final answer and then tells the model to continue
 * "if you have next steps". The run then ends with a remark like "all done", and the real answer
 * (a verdict, for example) is one step back. Returns such finished answers, oldest first.
 */
async function readAnswersBeforeAutoContinue(
  input: RuntimeRunInput,
  sessionId: string,
  parentId: string,
  logger?: OpenCodeApiLogger,
): Promise<string[]> {
  const answers: string[] = [];
  try {
    const payload = await requestJson<unknown>(input, {
      method: "GET",
      path: `/session/${encodeURIComponent(sessionId)}/message`,
      timeoutMs: 30_000,
    });
    const messages = (Array.isArray(payload) ? payload : []).map((message) => {
      const { info, parts } = asRecord(message);
      return { info: asRecord(info), parts: Array.isArray(parts) ? parts : [] };
    });
    let askedBy: string | null = parentId;
    while (askedBy) {
      const index = messages.findIndex(({ info }) => info.id === askedBy);
      const continued = messages[index]?.parts.some(
        (part) => asRecord(asRecord(part).metadata).compaction_continue === true,
      );
      if (!continued) break;
      const previous = messages
        .slice(0, index)
        .filter(({ info }) => info.role === "assistant" && info.summary !== true)
        .at(-1);
      // Any other reason to stop means the model was still working when the session was compacted.
      if (previous?.info.finish !== "stop") break;
      const text = extractTextFromParts(previous.parts);
      if (text) answers.unshift(text);
      askedBy = readString(previous.info.parentID);
    }
  } catch (error) {
    logger?.warn?.(
      { sessionId, error: error instanceof Error ? error.message : String(error) },
      "OpenCode history could not be read, using the last answer only",
    );
  }
  return answers;
}

async function parseJsonResponse<T>(response: Response): Promise<T> {
  const text = await response.text();
  if (text.trim().length === 0) {
    return {} as T;
  }
  return JSON.parse(text) as T;
}

async function requestJson<T>(
  input: RuntimeRunInput | RuntimeConnectionValidationInput | RuntimeModelListInput,
  options: {
    method: "GET" | "POST" | "PATCH" | "DELETE";
    path: string;
    body?: Record<string, unknown>;
    timeoutMs?: number;
    longRunning?: boolean;
    logger?: OpenCodeApiLogger;
    logMessage?: string;
  },
): Promise<T> {
  const baseUrl = resolveBaseUrl(input);
  const url = `${baseUrl}${options.path}`;
  const timeoutMs = options.timeoutMs ?? resolveRequestTimeoutMs(input as RuntimeRunInput);

  options.logger?.debug?.(
    {
      runtimeId: (input as RuntimeRunInput).runtimeId ?? null,
      method: options.method,
      path: options.path,
      timeoutMs,
      baseUrl,
      options: stripSensitiveOptions(asRecord((input as RuntimeRunInput).options)),
    },
    options.logMessage ?? "OpenCode request",
  );

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const requestInit: RequestInitWithDispatcher = {
      method: options.method,
      headers: buildHeaders(input),
      body: options.body ? JSON.stringify(options.body) : undefined,
      signal: controller.signal,
    };
    const useLongRunningDispatcher =
      options.longRunning && getEnv().AIF_RUNTIME_OPENCODE_LONG_RUNNING_DISPATCHER_ENABLED;
    const proxyDispatcher = resolveProxyDispatcher(
      url,
      process.env,
      useLongRunningDispatcher ? { bodyTimeout: 0, headersTimeout: 0 } : {},
    );
    if (proxyDispatcher) {
      requestInit.dispatcher = proxyDispatcher;
    } else if (useLongRunningDispatcher) {
      requestInit.dispatcher = getLongRunningOpenCodeDispatcher();
    }

    const response = await fetch(url, requestInit);

    if (!response.ok) {
      const bodyText = await response.text();
      throw classifyOpenCodeRuntimeError(
        new Error(safeProviderErrorMessage(bodyText, `OpenCode request failed at ${options.path}`)),
        response.status,
      );
    }

    return parseJsonResponse<T>(response);
  } catch (error) {
    if (error instanceof OpenCodeRuntimeAdapterError) throw error;
    if (error instanceof DOMException && error.name === "AbortError") {
      throw classifyOpenCodeRuntimeError(
        new Error(`OpenCode request timed out after ${timeoutMs}ms at ${options.path}`),
      );
    }
    throw classifyOpenCodeRuntimeError(error);
  } finally {
    clearTimeout(timeout);
  }
}

/**
 * A message that starts with "/skill-name" is plain text for OpenCode: only the model could decide
 * to load the skill, and it usually does not. Look the skill up and return its instructions.
 */
async function loadSkillInstructions(
  input: RuntimeRunInput,
  logger?: OpenCodeApiLogger,
): Promise<string | null> {
  const name = /^\s*\/([a-z0-9][a-z0-9-]*)(?=\s|$)/.exec(input.prompt)?.[1];
  if (!name) return null;
  try {
    const skills = await requestJson<unknown>(input, {
      method: "GET",
      path: "/skill",
      timeoutMs: 30_000,
      logger,
      logMessage: "Loading OpenCode skill",
    });
    const skill = (Array.isArray(skills) ? skills : [])
      .map(asRecord)
      .find((candidate) => candidate.name === name);
    const content = readString(skill?.content);
    if (content) {
      const directory = readString(skill?.location)?.replace(/\/[^/]*$/, "") ?? "unknown";
      return `The message starts with /${name}. Follow this skill; text after the command is its input. Its files are in ${directory}.\n<skill name="${name}">\n${content.trim()}\n</skill>`;
    }
    logger?.warn?.({ skill: name }, "OpenCode does not know the skill, sending the prompt only");
  } catch (error) {
    logger?.warn?.(
      { skill: name, error: error instanceof Error ? error.message : String(error) },
      "OpenCode skill could not be loaded, sending the prompt only",
    );
  }
  return null;
}

export async function createOpenCodeSession(
  input: RuntimeRunInput,
  logger?: OpenCodeApiLogger,
): Promise<RuntimeSession> {
  const payload = await requestJson<OpenCodeSessionResponse>(input, {
    method: "POST",
    path: "/session",
    body: {
      title: input.prompt.slice(0, 80),
    },
    logger,
    logMessage: "Creating OpenCode session",
  });

  return mapSession(payload, input.profileId, input.runtimeId, input.providerId ?? "opencode");
}

export async function runOpenCodeApi(
  input: RuntimeRunInput,
  logger?: OpenCodeApiLogger,
): Promise<RuntimeRunResult> {
  const runtimeId = input.runtimeId;
  const providerId = input.providerId ?? "opencode";

  logger?.info?.(
    {
      runtimeId,
      profileId: input.profileId ?? null,
      transport: "api",
      sessionId: input.sessionId ?? null,
      baseUrl: resolveBaseUrl(input),
      model: input.model ?? null,
      options: stripSensitiveOptions(asRecord(input.options)),
    },
    "OpenCode run started",
  );

  const session = input.sessionId
    ? await getOpenCodeSession(
        {
          runtimeId,
          providerId,
          profileId: input.profileId,
          projectRoot: input.projectRoot,
          sessionId: input.sessionId,
          options: input.options,
          headers: input.headers,
        },
        logger,
      )
    : await createOpenCodeSession(input, logger);

  const activeSession = session ?? (await createOpenCodeSession(input, logger));
  const modelSelection = parseModelSelection(input);
  const body: Record<string, unknown> = {
    parts: [{ type: "text", text: input.prompt }],
  };

  if (modelSelection.modelID) {
    body.model = {
      providerID: modelSelection.providerID,
      modelID: modelSelection.modelID,
    };
  }

  const system = [
    await loadSkillInstructions(input, logger),
    input.systemPrompt,
    input.execution?.systemPromptAppend,
  ].filter(Boolean);
  if (system.length > 0) {
    body.system = system.join("\n\n");
  }

  if (input.execution?.outputSchema) {
    body.outputFormat = {
      type: "json_schema",
      name: "response",
      schema: input.execution.outputSchema,
    };
  }

  const options = asRecord(input.options);
  const effort = resolveModelEffortOption(options, "reasoningEffort", OPENCODE_MODEL_EFFORT_LEVELS);
  if (effort) {
    body.reasoningEffort = effort;
  }

  // bypassPermissions parity: OpenCode resolves `agent` to the user's
  // configured default (or the built-in `build` agent). When the caller
  // requests a permission bypass, force `build` so a user-configured
  // restrictive default (e.g. `plan`) cannot block edits. Per-tool
  // "ask" permissions (.env*, external_directory, doom_loop) are still
  // enforced server-side — true parity would require responding to
  // /session/:id/permissions/:permissionID events over SSE.
  if (input.execution?.bypassPermissions) {
    body.agent = "build";
  }

  const postMessage = (messageBody: Record<string, unknown>) =>
    abortWhenRepeating(input, activeSession.id, logger, () =>
      requestJson<{ info?: unknown; parts?: unknown[] }>(input, {
        method: "POST",
        path: `/session/${encodeURIComponent(activeSession.id)}/message`,
        body: messageBody,
        longRunning: true,
        logger,
        logMessage: "Posting OpenCode session message",
      }),
    );

  let messagePayload = await postMessage(body);

  // OpenCode answers 200 even when the model run failed; the failure sits in
  // info.error. Treating that as success advances the task with no work done.
  for (let continuation = 1; ; continuation++) {
    const messageError = readAssistantError(messagePayload.info);
    if (!messageError) break;
    const classified = classifyOpenCodeRuntimeError(new Error(messageError));
    if (
      continuation > MAX_SESSION_CONTINUATIONS ||
      !canContinueAfter(messageError, classified.category)
    ) {
      throw classified;
    }
    logger?.warn?.(
      { runtimeId, sessionId: activeSession.id, continuation, category: classified.category },
      "OpenCode answer was cut off by a provider error, continuing the session",
    );
    const delayMs =
      classified.category === "rate_limit" ? CONTINUE_RATE_LIMIT_DELAY_MS : CONTINUE_DELAY_MS;
    await new Promise((resolve) => setTimeout(resolve, delayMs));
    messagePayload = await postMessage({
      ...body,
      parts: [{ type: "text", text: CONTINUE_PROMPT }],
    });
  }

  const parts = Array.isArray(messagePayload.parts) ? messagePayload.parts : [];
  const parentId = readString(asRecord(messagePayload.info).parentID);
  const earlierAnswers = parentId
    ? await readAnswersBeforeAutoContinue(input, activeSession.id, parentId, logger)
    : [];
  const outputText = [...earlierAnswers, extractTextFromParts(parts)].filter(Boolean).join("\n\n");
  const event: RuntimeEvent = {
    type: "stream:text",
    timestamp: new Date().toISOString(),
    message: outputText,
    data: {
      sessionId: activeSession.id,
      partCount: parts.length,
    },
  };

  if (outputText.length > 0 && input.execution?.onEvent) {
    input.execution.onEvent(event);
  }

  logger?.info?.(
    {
      runtimeId,
      profileId: input.profileId ?? null,
      sessionId: activeSession.id,
      outputLength: outputText.length,
      eventSent: outputText.length > 0 && Boolean(input.execution?.onEvent),
    },
    "OpenCode run completed",
  );

  return {
    outputText,
    sessionId: activeSession.id,
    session: activeSession,
    events: outputText.length > 0 ? [event] : [],
    usage: null,
    raw: messagePayload,
  };
}

export async function listOpenCodeSessions(
  input: RuntimeSessionListInput,
  logger?: OpenCodeApiLogger,
): Promise<RuntimeSession[]> {
  const payload = await requestJson<OpenCodeSessionResponse[]>(
    {
      runtimeId: input.runtimeId,
      providerId: input.providerId,
      profileId: input.profileId,
      options: input.options,
      headers: input.headers,
    },
    {
      method: "GET",
      path: "/session",
      logger,
      logMessage: "Listing OpenCode sessions",
    },
  );

  const sessions = (Array.isArray(payload) ? payload : []).map((session) =>
    mapSession(session, input.profileId, input.runtimeId, input.providerId ?? "opencode"),
  );

  return input.limit ? sessions.slice(0, input.limit) : sessions;
}

export async function getOpenCodeSession(
  input: RuntimeSessionGetInput,
  logger?: OpenCodeApiLogger,
): Promise<RuntimeSession | null> {
  try {
    const payload = await requestJson<OpenCodeSessionResponse>(
      {
        runtimeId: input.runtimeId,
        providerId: input.providerId,
        profileId: input.profileId,
        options: input.options,
        headers: input.headers,
      },
      {
        method: "GET",
        path: `/session/${encodeURIComponent(input.sessionId)}`,
        logger,
        logMessage: "Getting OpenCode session",
      },
    );

    if (!payload?.id) {
      return null;
    }

    return mapSession(payload, input.profileId, input.runtimeId, input.providerId ?? "opencode");
  } catch (error) {
    const classified =
      error instanceof OpenCodeRuntimeAdapterError ? error : classifyOpenCodeRuntimeError(error);
    // Treat session-specific errors or HTTP 404 on /session/:id as session-not-found
    const isSessionNotFound =
      classified.adapterCode === "OPENCODE_SESSION_ERROR" || classified.httpStatus === 404;
    if (isSessionNotFound) {
      logger?.warn?.(
        {
          runtimeId: input.runtimeId,
          sessionId: input.sessionId,
          error: classified.message,
        },
        "OpenCode session not found",
      );
      return null;
    }
    throw classified;
  }
}

export async function listOpenCodeSessionEvents(
  input: RuntimeSessionEventsInput,
  logger?: OpenCodeApiLogger,
): Promise<RuntimeEvent[]> {
  const payload = await requestJson<Array<{ info?: Record<string, unknown>; parts?: unknown[] }>>(
    {
      runtimeId: input.runtimeId,
      providerId: input.providerId,
      profileId: input.profileId,
      options: input.options,
      headers: input.headers,
    },
    {
      method: "GET",
      path: `/session/${encodeURIComponent(input.sessionId)}/message${
        input.limit ? `?limit=${input.limit}` : ""
      }`,
      logger,
      logMessage: "Listing OpenCode session messages",
    },
  );

  const events: RuntimeEvent[] = [];
  for (const message of Array.isArray(payload) ? payload : []) {
    const info = asRecord(message.info);
    const parts = Array.isArray(message.parts) ? message.parts : [];
    const text = extractTextFromParts(parts);
    if (!text) continue;

    events.push({
      type: "session-message",
      timestamp: toIso(info.time),
      level: "info",
      message: text,
      data: {
        id: readString(info.id) ?? undefined,
        role: readString(info.role) ?? "assistant",
      },
    });
  }

  return events;
}

export async function validateOpenCodeApiConnection(
  input: RuntimeConnectionValidationInput,
): Promise<RuntimeConnectionValidationResult> {
  try {
    const payload = await requestJson<{ healthy?: boolean; version?: string }>(input, {
      method: "GET",
      path: "/global/health",
      logMessage: "Validating OpenCode API connection",
    });

    if (!payload.healthy) {
      return {
        ok: false,
        message: "OpenCode health check failed",
      };
    }

    return {
      ok: true,
      message: `OpenCode API connection validated (version: ${payload.version ?? "unknown"})`,
    };
  } catch (error) {
    throw classifyOpenCodeRuntimeError(error);
  }
}

function extractModelsFromProvider(provider: unknown): RuntimeModel[] {
  const record = asRecord(provider);
  const providerID = readString(record.id) ?? readString(record.providerID) ?? "opencode";
  const modelsValue = record.models;
  const modelEntries: Array<[string | null, unknown]> = Array.isArray(modelsValue)
    ? modelsValue.map((model) => [null, model])
    : Object.entries(asRecord(modelsValue));

  const models: RuntimeModel[] = [];
  for (const [fallbackModelID, model] of modelEntries) {
    if (typeof model === "string") {
      const modelID = fallbackModelID ?? readString(model);
      if (!modelID) continue;
      models.push({
        id: `${providerID}/${modelID}`,
        label: `${providerID}/${modelID}`,
        supportsStreaming: true,
      });
      continue;
    }

    const modelRecord = asRecord(model);
    const modelID =
      readString(modelRecord.id) ?? readString(modelRecord.modelID) ?? fallbackModelID;
    if (!modelID) continue;

    const metadata: Record<string, unknown> = {
      providerID,
      modelID,
    };
    const variants = asRecord(modelRecord.variants);
    const supportedEffortLevels = normalizeModelEffortLevels(
      Object.values(variants).map((variant) => {
        const variantRecord = asRecord(variant);
        return variantRecord.disabled === true ? null : variantRecord.reasoningEffort;
      }),
    );
    if (supportedEffortLevels) {
      metadata.supportsEffort = true;
      metadata.supportedEffortLevels = supportedEffortLevels;
    } else {
      const reasoningCapability = asRecord(modelRecord.capabilities).reasoning;
      if (typeof reasoningCapability === "boolean") {
        metadata.supportsEffort = reasoningCapability;
      }
    }

    models.push({
      id: `${providerID}/${modelID}`,
      label: readString(modelRecord.name) ?? `${providerID}/${modelID}`,
      supportsStreaming: true,
      metadata,
    });
  }

  return models;
}

export async function listOpenCodeApiModels(
  input: RuntimeConnectionValidationInput | RuntimeModelListInput,
): Promise<RuntimeModel[]> {
  try {
    const payload = await requestJson<{ providers?: unknown[] }>(
      {
        runtimeId: input.runtimeId,
        providerId: input.providerId,
        profileId: input.profileId,
        options: (input as RuntimeConnectionValidationInput).options,
      },
      {
        method: "GET",
        path: "/config/providers",
        logMessage: "Listing OpenCode models",
      },
    );

    const providers = Array.isArray(payload.providers) ? payload.providers : [];
    const models = providers.flatMap((provider) => extractModelsFromProvider(provider));

    return models;
  } catch (error) {
    throw classifyOpenCodeRuntimeError(error);
  }
}
