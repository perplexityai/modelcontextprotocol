import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { fetch as undiciFetch, ProxyAgent } from "undici";
import type {
  Message,
  AgentResponse,
  AgentSearchResult,
  AgentToolOptions,
  AgentCallHooks,
  ApiKeyProvider,
  ContextRequestBody,
  ContextResponse,
  PerplexityServerOptions,
  SearchOptions,
  SearchResponse,
  SearchType,
  UndiciRequestOptions
} from "./types.js";
import { AgentResponseSchema, ContextResponseSchema, SearchResponseSchema } from "./validation.js";

export type { ApiKeyProvider, PerplexityServerOptions } from "./types.js";

const PERPLEXITY_API_KEY = process.env.PERPLEXITY_API_KEY;
const PERPLEXITY_BASE_URL = process.env.PERPLEXITY_BASE_URL || "https://api.perplexity.ai";
const VERSION = "1.5.1";

// Agent API effort levels backing each tool: https://docs.perplexity.ai/docs/agent-api/effort
// The *_PRESET names are kept because the package exports them.
export const ASK_PRESET = "fast";
export const REASON_PRESET = "medium";
export const RESEARCH_PRESET = "high";

export function getProxyUrl(): string | undefined {
  return process.env.PERPLEXITY_PROXY ||
         process.env.HTTPS_PROXY ||
         process.env.HTTP_PROXY ||
         undefined;
}

export async function proxyAwareFetch(url: string, options: RequestInit = {}): Promise<Response> {
  const proxyUrl = getProxyUrl();

  if (proxyUrl) {
    const proxyAgent = new ProxyAgent(proxyUrl);
    const undiciOptions: UndiciRequestOptions = {
      ...options,
      dispatcher: proxyAgent,
    };
    const response = await undiciFetch(url, undiciOptions);
    return response as unknown as Response;
  }

  return fetch(url, options);
}

export function validateMessages(messages: unknown, toolName: string): asserts messages is Message[] {
  if (!Array.isArray(messages)) {
    throw new Error(`Invalid arguments for ${toolName}: 'messages' must be an array`);
  }

  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i];
    if (!msg || typeof msg !== 'object') {
      throw new Error(`Invalid message at index ${i}: must be an object`);
    }
    if (!msg.role || typeof msg.role !== 'string') {
      throw new Error(`Invalid message at index ${i}: 'role' must be a string`);
    }
    if (msg.content === undefined || msg.content === null || typeof msg.content !== 'string') {
      throw new Error(`Invalid message at index ${i}: 'content' must be a string`);
    }
  }
}

async function makeApiRequest(
  endpoint: string,
  body: Record<string, unknown>,
  serviceOrigin: string | undefined,
  signal?: AbortSignal,
  apiKey?: ApiKeyProvider,
): Promise<Response> {
  // A configured provider fully replaces the env var: falling back would let
  // a multi-tenant misconfiguration silently bill the process-wide key.
  let resolvedApiKey: string | undefined;
  if (apiKey) {
    resolvedApiKey = apiKey();
    if (!resolvedApiKey) {
      throw new Error("API key provider returned no key");
    }
  } else {
    resolvedApiKey = PERPLEXITY_API_KEY;
    if (!resolvedApiKey) {
      throw new Error("PERPLEXITY_API_KEY environment variable is required");
    }
  }

  // Read timeout fresh each time to respect env var changes
  const TIMEOUT_MS = parseInt(process.env.PERPLEXITY_TIMEOUT_MS || "300000", 10);

  // Append to the base path so a query string in the base URL is preserved.
  const url = new URL(PERPLEXITY_BASE_URL);
  url.pathname = `${url.pathname.replace(/\/$/, "")}/${endpoint}`;
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), TIMEOUT_MS);
  // An abort from the caller's signal also tears down an in-flight body stream.
  if (signal) {
    if (signal.aborted) {
      controller.abort();
    } else {
      signal.addEventListener("abort", () => controller.abort(), { once: true });
    }
  }

  let response;
  try {
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      "Authorization": `Bearer ${resolvedApiKey}`,
      "User-Agent": `perplexity-mcp/${VERSION}`,
      "X-Source": "pplx-mcp-server",
      "X-Pplx-Integration": `perplexity-mcp/${VERSION}`,
    };
    if (serviceOrigin) {
      headers["X-Service"] = serviceOrigin;
    }
    response = await proxyAwareFetch(url.toString(), {
      method: "POST",
      headers,
      body: JSON.stringify(body),
      signal: controller.signal,
    });
  } catch (error) {
    clearTimeout(timeoutId);
    if (error instanceof Error && error.name === "AbortError") {
      if (signal?.aborted) {
        // The caller knows whether its signal meant cancellation or deadline.
        throw error;
      }
      throw new Error(`Request timeout: Perplexity API did not respond within ${TIMEOUT_MS}ms. Consider increasing PERPLEXITY_TIMEOUT_MS.`);
    }
    throw new Error(`Network error while calling Perplexity API: ${error}`);
  }
  clearTimeout(timeoutId);

  if (!response.ok) {
    let errorText;
    try {
      errorText = await response.text();
    } catch (parseError) {
      if (signal?.aborted) {
        throw parseError;
      }
      errorText = "Unable to parse error response";
    }
    throw new Error(
      `Perplexity API error: ${response.status} ${response.statusText}\n${errorText}`
    );
  }

  return response;
}

/**
 * Make a non-streamed API request and read its JSON body, with
 * PERPLEXITY_TIMEOUT_MS bounding the whole call. makeApiRequest's own timer
 * only covers the time to response headers, so without this a response whose
 * body never finishes would leave the tool call hanging forever.
 */
async function requestJson<T>(
  endpoint: string,
  body: Record<string, unknown>,
  serviceOrigin: string | undefined,
  signal: AbortSignal | undefined,
  apiKey: ApiKeyProvider | undefined,
  parse: (json: unknown) => T,
  apiName: string,
): Promise<T> {
  const TIMEOUT_MS = parseInt(process.env.PERPLEXITY_TIMEOUT_MS || "300000", 10);
  const deadline = new AbortController();
  const timeoutId = setTimeout(() => deadline.abort(), TIMEOUT_MS);
  const abortDeadline = () => deadline.abort();
  if (signal) {
    if (signal.aborted) {
      deadline.abort();
    } else {
      signal.addEventListener("abort", abortDeadline, { once: true });
    }
  }
  try {
    const response = await makeApiRequest(endpoint, body, serviceOrigin, deadline.signal, apiKey);
    try {
      return parse(await response.json());
    } catch (error) {
      if (deadline.signal.aborted) {
        throw error;
      }
      throw new Error(`Failed to parse JSON response from Perplexity ${apiName} API: ${error}`);
    }
  } catch (error) {
    if (signal?.aborted) {
      // The caller knows whether its signal meant cancellation or deadline.
      throw error;
    }
    if (deadline.signal.aborted) {
      throw new Error(`Request timeout: Perplexity API did not respond within ${TIMEOUT_MS}ms. Consider increasing PERPLEXITY_TIMEOUT_MS.`);
    }
    throw error;
  } finally {
    clearTimeout(timeoutId);
    signal?.removeEventListener("abort", abortDeadline);
  }
}

/** Best-effort cancellation of an agent run so an abandoned request stops billing. */
export async function cancelAgentResponse(responseId: string, serviceOrigin?: string, apiKey?: ApiKeyProvider): Promise<void> {
  try {
    await makeApiRequest(`v1/agent/${encodeURIComponent(responseId)}/cancel`, {}, serviceOrigin, undefined, apiKey);
  } catch {
    // The run may already be terminal; nothing actionable either way.
  }
}

/**
 * Consume an Agent API SSE stream and return the final response object.
 * Emits progress via hooks.onProgress as reasoning events arrive.
 */
export async function consumeAgentStream(
  response: Response,
  hooks?: AgentCallHooks,
  serviceOrigin?: string,
  deadlineSignal?: AbortSignal,
  apiKey?: ApiKeyProvider,
): Promise<AgentResponse> {
  const body = response.body;
  if (!body) {
    throw new Error("Response body is null");
  }

  const reader = (body as ReadableStream<Uint8Array>).getReader();
  const decoder = new TextDecoder();

  let buffer = "";
  let eventName: string | undefined;
  let responseId: string | undefined;
  let finalResponse: unknown;
  let streamError: string | undefined;

  const handleEvent = (type: string, parsed: Record<string, unknown>) => {
    const eventResponse = parsed.response as { id?: string } | undefined;
    if (eventResponse?.id) {
      responseId = eventResponse.id;
    }
    switch (type) {
      case "response.completed":
      // A response that stops early (for example at max_output_tokens) ends
      // with response.incomplete instead; keep its partial answer.
      case "response.incomplete":
        finalResponse = parsed.response;
        break;
      case "response.failed": {
        const error = parsed.error as { message?: string } | undefined;
        streamError = error?.message || "Agent request failed";
        break;
      }
      case "response.cancelled":
        streamError = "Agent request was cancelled";
        break;
      case "error": {
        const error = parsed.error as { message?: string } | undefined;
        streamError = error?.message || (typeof parsed.message === "string" ? parsed.message : "Agent request failed");
        break;
      }
      case "response.reasoning.search_queries": {
        const queries = Array.isArray(parsed.queries) ? parsed.queries.filter((q) => typeof q === "string") : [];
        if (queries.length > 0) {
          hooks?.onProgress?.({ message: `Searching: ${queries.join(" | ")}` });
        }
        break;
      }
      case "response.reasoning.search_results": {
        const results = Array.isArray(parsed.results) ? parsed.results : [];
        if (results.length > 0) {
          hooks?.onProgress?.({ message: `Reading ${results.length} search results` });
        }
        break;
      }
      case "response.reasoning.fetch_url_queries":
        hooks?.onProgress?.({ message: "Fetching page content" });
        break;
      case "response.output_item.added": {
        const item = parsed.item as { type?: string } | undefined;
        if (item?.type === "message") {
          hooks?.onProgress?.({ message: "Writing answer" });
        }
        break;
      }
    }
  };

  // Stop reading as soon as a terminal event is in hand: waiting for the
  // server to close the socket would let a deadline abort in the tail window
  // discard an already-received (and billed) answer.
  const isTerminal = () => finalResponse !== undefined || streamError !== undefined;

  try {
    while (!isTerminal()) {
      const { done, value } = await reader.read();
      if (done) break;

      buffer += decoder.decode(value, { stream: true });

      const lines = buffer.split("\n");
      // Keep the last potentially incomplete line in the buffer
      buffer = lines.pop() || "";

      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed) {
          eventName = undefined;
          continue;
        }
        if (trimmed.startsWith("event:")) {
          eventName = trimmed.slice("event:".length).trim();
          continue;
        }
        if (!trimmed.startsWith("data:")) continue;

        const data = trimmed.slice("data:".length).trim();
        if (data === "[DONE]") continue;

        try {
          const parsed = JSON.parse(data) as Record<string, unknown>;
          const type = typeof parsed.type === "string" ? parsed.type : eventName;
          if (type) {
            handleEvent(type, parsed);
          }
        } catch {
          // Skip malformed JSON chunks (e.g. keep-alive pings)
        }
        if (isTerminal()) break;
      }
    }
    if (isTerminal()) {
      void reader.cancel().catch(() => {});
    }
  } catch (error) {
    if (hooks?.signal?.aborted || deadlineSignal?.aborted) {
      if (responseId) {
        // Stop the server-side run so an abandoned request stops billing.
        void cancelAgentResponse(responseId, serviceOrigin, apiKey);
      }
      if (hooks?.signal?.aborted) {
        throw new Error("Request cancelled");
      }
      throw error;
    }
    throw new Error(`Network error while streaming from Perplexity API: ${error}`);
  }

  if (hooks?.signal?.aborted) {
    if (responseId) {
      void cancelAgentResponse(responseId, serviceOrigin, apiKey);
    }
    throw new Error("Request cancelled");
  }

  if (streamError) {
    throw new Error(`Perplexity API error: ${streamError}`);
  }

  if (!finalResponse) {
    throw new Error("Agent stream ended without a completed response");
  }

  try {
    return AgentResponseSchema.parse(finalResponse) as AgentResponse;
  } catch (error) {
    throw new Error(`Invalid response from Perplexity Agent API: ${error}`);
  }
}

export function extractAgentText(response: AgentResponse): string {
  return response.output
    .filter((item) => item.type === "message")
    .flatMap((item) => item.content ?? [])
    .filter((part) => part.type === "output_text" && typeof part.text === "string")
    .map((part) => part.text as string)
    .join("");
}

/**
 * Append the "Citations:" block ("[n] url" lines) to the answer text, keyed
 * by the numeric search-result ids that inline references point at. The
 * answer body is never modified: bracketed tokens also appear in code, LaTeX,
 * and slice syntax, so any rewrite risks corrupting the answer. If ids are
 * missing or ambiguous, all unique source URLs are appended with positional
 * numbering instead.
 */
export function formatAgentResponseText(response: AgentResponse): string {
  const text = extractAgentText(response);

  const entries: Array<{ id?: number | null; url: string }> = [];
  const urlById = new Map<number, string>();
  let idsUsable = true;
  for (const item of response.output) {
    if (item.type !== "search_results" || !Array.isArray(item.results)) continue;
    for (const result of item.results as AgentSearchResult[]) {
      if (!result.url) continue;
      entries.push({ id: result.id, url: result.url });
      if (typeof result.id !== "number") {
        idsUsable = false;
        continue;
      }
      const existing = urlById.get(result.id);
      if (existing === undefined) {
        urlById.set(result.id, result.url);
      } else if (existing !== result.url) {
        idsUsable = false;
      }
    }
  }

  if (entries.length === 0) {
    return text;
  }

  let output = text + "\n\nCitations:\n";
  if (idsUsable) {
    const emitted = new Set<number>();
    for (const entry of entries) {
      const id = entry.id as number;
      if (emitted.has(id)) continue;
      emitted.add(id);
      output += `[${id}] ${entry.url}\n`;
    }
    return output;
  }

  const seen = new Set<string>();
  let position = 0;
  for (const entry of entries) {
    if (seen.has(entry.url)) continue;
    seen.add(entry.url);
    position += 1;
    output += `[${position}] ${entry.url}\n`;
  }
  return output;
}

function buildWebSearchTool(options?: AgentToolOptions): Record<string, unknown> | undefined {
  if (!options) return undefined;
  // Local compatibility policy, not an upstream equivalence to Sonar's sizes.
  // Explicit budgets override either legacy default independently.
  const legacyBudgets = options.search_context_size && {
    low: { max_tokens: 2000, max_tokens_per_page: 512 },
    medium: { max_tokens: 4000, max_tokens_per_page: 1024 },
    high: { max_tokens: 8000, max_tokens_per_page: 2048 },
  }[options.search_context_size];
  const maxTokens = options.max_tokens ?? (legacyBudgets && legacyBudgets.max_tokens);
  const maxTokensPerPage = options.max_tokens_per_page ?? (legacyBudgets && legacyBudgets.max_tokens_per_page);
  const filters: Record<string, unknown> = {
    ...(options.search_recency_filter && { search_recency_filter: options.search_recency_filter }),
    ...(options.search_domain_filter && { search_domain_filter: options.search_domain_filter }),
  };
  const tool: Record<string, unknown> = {
    type: "web_search",
    ...(Object.keys(filters).length > 0 && { filters }),
    ...(maxTokens !== undefined && { max_tokens: maxTokens }),
    ...(maxTokensPerPage !== undefined && { max_tokens_per_page: maxTokensPerPage }),
  };
  // No override means the effort level's own web_search config stays in effect.
  return Object.keys(tool).length > 1 ? tool : undefined;
}

export async function performAgentResponse(
  messages: Message[],
  effort: string,
  serviceOrigin?: string,
  options?: AgentToolOptions,
  hooks?: AgentCallHooks,
  apiKey?: ApiKeyProvider,
): Promise<string> {
  // Listing web_search makes it directly callable, so research keeps citations and search progress.
  const webSearchTool = buildWebSearchTool(options) ??
    (effort === RESEARCH_PRESET ? { type: "web_search" } : undefined);

  const body: Record<string, unknown> = {
    effort,
    input: messages.map((message) => ({
      type: "message",
      role: message.role,
      content: message.content,
    })),
    // Always stream: long runs outlive intermediate proxy timeouts, and the
    // reasoning events double as progress reporting.
    stream: true,
    ...(webSearchTool && { tools: [webSearchTool] }),
  };

  // PERPLEXITY_TIMEOUT_MS bounds the whole call, not just time-to-headers:
  // streamed responses return headers immediately, so a headers-only timeout
  // would never fire.
  const TIMEOUT_MS = parseInt(process.env.PERPLEXITY_TIMEOUT_MS || "300000", 10);
  const deadline = new AbortController();
  const timeoutId = setTimeout(() => deadline.abort(), TIMEOUT_MS);
  const abortDeadline = () => deadline.abort();
  if (hooks?.signal) {
    if (hooks.signal.aborted) {
      deadline.abort();
    } else {
      hooks.signal.addEventListener("abort", abortDeadline, { once: true });
    }
  }

  try {
    const response = await makeApiRequest("v1/agent", body, serviceOrigin, deadline.signal, apiKey);
    const agentResponse = await consumeAgentStream(response, hooks, serviceOrigin, deadline.signal, apiKey);
    const text = formatAgentResponseText(agentResponse);
    if (agentResponse.status !== "incomplete") {
      return text;
    }
    const reason = agentResponse.incomplete_details?.reason || "unknown";
    return `${text}\n\n[The answer is incomplete. Reason: ${reason}]`;
  } catch (error) {
    if (hooks?.signal?.aborted) {
      throw new Error("Request cancelled");
    }
    if (deadline.signal.aborted) {
      throw new Error(`Request timeout: Perplexity API did not respond within ${TIMEOUT_MS}ms. Consider increasing PERPLEXITY_TIMEOUT_MS.`);
    }
    throw error;
  } finally {
    clearTimeout(timeoutId);
    hooks?.signal?.removeEventListener("abort", abortDeadline);
  }
}

export function formatSearchResults(data: SearchResponse): string {
  if (!data.results || !Array.isArray(data.results)) {
    return "No search results found.";
  }

  let formattedResults = `Found ${data.results.length} search results:\n\n`;

  data.results.forEach((result, index) => {
    formattedResults += `${index + 1}. **${result.title?.trim() ? result.title : result.url}**\n`;
    formattedResults += `   URL: ${result.url}\n`;
    if (result.snippet) {
      formattedResults += `   ${result.snippet}\n`;
    }
    if (result.date) {
      formattedResults += `   Date: ${result.date}\n`;
    }
    if (result.last_updated) {
      formattedResults += `   Last updated: ${result.last_updated}\n`;
    }
    formattedResults += `\n`;
  });

  if (data.server_time) {
    formattedResults += `Server time: ${data.server_time}\n`;
  }

  return formattedResults;
}

export async function performSearch(
  query: string | string[],
  maxResults: number = 10,
  maxTokensPerPage: number = 1024,
  country?: string,
  filters?: SearchOptions,
  serviceOrigin?: string,
  apiKey?: ApiKeyProvider,
): Promise<string> {
  const body: Record<string, unknown> = {
    query: query,
    max_results: maxResults,
    max_tokens_per_page: maxTokensPerPage,
    ...(country && { country }),
    ...(filters?.latitude !== undefined && { latitude: filters.latitude }),
    ...(filters?.longitude !== undefined && { longitude: filters.longitude }),
    ...(filters?.search_recency_filter && { search_recency_filter: filters.search_recency_filter }),
    ...(filters?.search_domain_filter && { search_domain_filter: filters.search_domain_filter }),
    ...(filters?.search_type && { search_type: filters.search_type }),
    ...(filters?.search_language_filter && { search_language_filter: filters.search_language_filter }),
    ...(filters?.search_after_date_filter !== undefined && { search_after_date_filter: filters.search_after_date_filter }),
    ...(filters?.search_before_date_filter !== undefined && { search_before_date_filter: filters.search_before_date_filter }),
    ...(filters?.last_updated_after_filter !== undefined && { last_updated_after_filter: filters.last_updated_after_filter }),
    ...(filters?.last_updated_before_filter !== undefined && { last_updated_before_filter: filters.last_updated_before_filter }),
    ...(filters?.snapshot_as_of !== undefined && { snapshot_as_of: filters.snapshot_as_of }),
    ...(filters?.display_server_time !== undefined && { display_server_time: filters.display_server_time }),
  };

  const data: SearchResponse = await requestJson(
    "search", body, serviceOrigin, undefined, apiKey,
    (json) => SearchResponseSchema.parse(json), "Search",
  );

  return formatSearchResults(data);
}

export function formatContextResults(data: ContextResponse): string {
  const text = (value: unknown) => (typeof value === "string" ? value : JSON.stringify(value));

  let formatted = `Context results for ${data.results.length} ${data.results.length === 1 ? "URL" : "URLs"}:\n\n`;

  data.results.forEach((result, index) => {
    formatted += `${index + 1}. URL: ${result.url}\n`;
    formatted += `   Status: ${result.status.type}\n`;
    if (result.status.status_code != null) {
      formatted += `   Status code: ${result.status.status_code}\n`;
    }
    if (result.status.message) {
      formatted += `   Message: ${result.status.message}\n`;
    }
    if (result.metadata) {
      formatted += `   Metadata:\n`;
      for (const [key, value] of Object.entries(result.metadata)) {
        formatted += `     ${key}: ${text(value)}\n`;
      }
    }
    if (result.criteria) {
      formatted += `   Criteria:\n`;
      for (const [id, answer] of Object.entries(result.criteria)) {
        formatted += `     ${id}: ${answer.type} ${answer.noul}\n`;
      }
    }
    if (result.highlights != null) {
      formatted += `   Highlights:\n${result.highlights}\n`;
    }
    if (result.markdown != null) {
      formatted += `   Markdown:\n${result.markdown}\n`;
    }
    if (result.html != null) {
      formatted += `   HTML:\n${result.html}\n`;
    }
    if (result.links) {
      formatted += `   Links (${result.links.length}):\n`;
      for (const link of result.links) {
        formatted += `   - ${link}\n`;
      }
    }
    formatted += `\n`;
  });

  if (data.usage?.fetched_urls != null) {
    formatted += `Billed URLs: ${data.usage.fetched_urls}\n`;
  }
  if (data.usage?.cost?.total_cost != null) {
    formatted += `Cost: ${data.usage.cost.total_cost}${data.usage.cost.currency ? ` ${data.usage.cost.currency}` : ""}\n`;
  }
  if (data.usage?.criteria?.input_tokens != null) {
    formatted += `Criteria input tokens: ${data.usage.criteria.input_tokens}\n`;
  }
  if (data.request_id) {
    formatted += `Request ID: ${data.request_id}\n`;
  }

  return formatted;
}

export async function performContext(
  request: ContextRequestBody,
  serviceOrigin?: string,
  apiKey?: ApiKeyProvider,
  signal?: AbortSignal,
): Promise<string> {
  // Let the API apply its defaults. timeout_ms covers the whole request,
  // including highlights and criteria scoring.
  const data: ContextResponse = await requestJson(
    "v1/context", { ...request }, serviceOrigin, signal, apiKey,
    (json) => ContextResponseSchema.parse(json), "Context",
  );

  return formatContextResults(data);
}

interface ToolExtra {
  signal?: AbortSignal;
  _meta?: { progressToken?: string | number };
  sendNotification?: (notification: {
    method: string;
    params: Record<string, unknown>;
  }) => Promise<void>;
}

function buildHooks(extra: ToolExtra | undefined): AgentCallHooks {
  const progressToken = extra?._meta?.progressToken;
  const sendNotification = extra?.sendNotification;
  let progress = 0;
  return {
    signal: extra?.signal,
    onProgress:
      progressToken !== undefined && sendNotification
        ? (update) => {
            void sendNotification({
              method: "notifications/progress",
              params: {
                progressToken,
                progress: ++progress,
                message: update.message,
              },
            }).catch(() => {});
          }
        : undefined,
  };
}

export function createPerplexityServer(serviceOrigin?: string, serverOptions?: PerplexityServerOptions) {
  const server = new McpServer(
    {
      name: "ai.perplexity/mcp-server",
      version: VERSION,
    },
    {
      instructions:
        "Perplexity AI server for web-grounded search, research, and reasoning, backed by the Perplexity Agent API. " +
        "Use perplexity_search for finding URLs, facts, recent news, and people. Supports recency, date, and language filters, domain restrictions, and fast search. " +
        "Use perplexity_context to read the content of pages when you have the URLs. " +
        "Use perplexity_ask for quick AI-answered questions with citations. Supports recency filters, domain restrictions, and search token budgets. " +
        "Use perplexity_research for in-depth multi-source investigation (slow, can take minutes). " +
        "Use perplexity_reason for complex analysis requiring step-by-step logic. Supports recency filters, domain restrictions, and search token budgets. " +
        "All tools are read-only. perplexity_context can return a stored copy of a page.",
    }
  );

  const messageSchema = z.object({
    role: z.enum(["system", "user", "assistant"]).describe("Role of the message sender"),
    content: z.string().describe("The content of the message"),
  });

  const messagesField = z.array(messageSchema).describe("Array of conversation messages");

  const searchRecencyFilterField = z.enum(["hour", "day", "week", "month", "year"]).optional()
    .describe("Filter search results by recency. Use 'hour' for very recent news, 'day' for today's updates, 'week' for this week, etc.");

  const searchDomainFilterField = z.array(z.string()).optional()
    .describe("Restrict search results to specific domains (e.g., ['wikipedia.org', 'arxiv.org']). Use '-' prefix for exclusion (e.g., ['-reddit.com']).");

  const searchContextSizeField = z.enum(["low", "medium", "high"]).optional()
    .describe("Deprecated compatibility shorthand for search token budgets: low=2000/512, medium=4000/1024, high=8000/2048 (total/per-page). Explicit max_tokens and max_tokens_per_page override these defaults.");
  const MAX_SEARCH_TOKENS = 120_000;
  const MAX_SEARCH_TOKENS_PER_PAGE = 20_000;
  const maxTokensField = z.number().int().positive().max(MAX_SEARCH_TOKENS).optional()
    .describe("Maximum total search-context tokens, not generated answer tokens. Overrides the legacy search_context_size total budget.");
  const maxTokensPerPageField = z.number().int().positive().max(MAX_SEARCH_TOKENS_PER_PAGE).optional()
    .describe("Maximum search-context tokens extracted per result page. Overrides the legacy search_context_size per-page budget.");

  const responseOutputSchema = {
    response: z.string().describe("AI-generated text response with numbered citation references"),
  };

  // Input schemas
  const askAndReasonInputSchema = {
    messages: messagesField,
    search_recency_filter: searchRecencyFilterField,
    search_domain_filter: searchDomainFilterField,
    search_context_size: searchContextSizeField,
    max_tokens: maxTokensField,
    max_tokens_per_page: maxTokensPerPageField,
  };
  const researchInputSchema = {
    messages: messagesField,
  };

  server.registerTool(
    "perplexity_ask",
    {
      title: "Ask Perplexity",
      description: "Answer a question using web-grounded AI (Perplexity Agent API, " + ASK_PRESET + " effort level). " +
        "Best for: quick factual questions, summaries, explanations, and general Q&A. " +
        "Returns a text response with numbered citations. Fastest and cheapest option. " +
        "Supports filtering by recency (hour/day/week/month/year), domain restrictions, and search token budgets. " +
        "For in-depth multi-source research, use perplexity_research instead. " +
        "For step-by-step reasoning and analysis, use perplexity_reason instead.",
      inputSchema: askAndReasonInputSchema as any,
      outputSchema: responseOutputSchema as any,
      annotations: {
        readOnlyHint: true,
        openWorldHint: true,
        idempotentHint: false,
        destructiveHint: false,
      },
    },
    async (args: any, extra: any) => {
      const { messages, search_recency_filter, search_domain_filter, search_context_size, max_tokens, max_tokens_per_page } = args as {
        messages: Message[];
        search_recency_filter?: "hour" | "day" | "week" | "month" | "year";
        search_domain_filter?: string[];
        search_context_size?: "low" | "medium" | "high";
        max_tokens?: number;
        max_tokens_per_page?: number;
      };
      validateMessages(messages, "perplexity_ask");
      const options = {
        ...(search_recency_filter && { search_recency_filter }),
        ...(search_domain_filter && { search_domain_filter }),
        ...(search_context_size && { search_context_size }),
        ...(max_tokens !== undefined && { max_tokens }),
        ...(max_tokens_per_page !== undefined && { max_tokens_per_page }),
      };
      const result = await performAgentResponse(
        messages,
        ASK_PRESET,
        serviceOrigin,
        Object.keys(options).length > 0 ? options : undefined,
        buildHooks(extra),
        serverOptions?.apiKey,
      );
      return {
        content: [{ type: "text" as const, text: result }],
        structuredContent: { response: result },
      };
    }
  );

  server.registerTool(
    "perplexity_research",
    {
      title: "Deep Research",
      description: "Conduct deep, multi-source research on a topic (Perplexity Agent API, " + RESEARCH_PRESET + " effort level). " +
        "Best for: literature reviews, comprehensive overviews, investigative queries needing " +
        "many sources. Returns a detailed response with numbered citations. " +
        "Significantly slower than other tools (can take minutes). " +
        "For quick factual questions, use perplexity_ask instead. " +
        "For logical analysis and reasoning, use perplexity_reason instead.",
      inputSchema: researchInputSchema as any,
      outputSchema: responseOutputSchema as any,
      annotations: {
        readOnlyHint: true,
        openWorldHint: true,
        idempotentHint: false,
        destructiveHint: false,
      },
    },
    async (args: any, extra: any) => {
      const { messages } = args as { messages: Message[] };
      validateMessages(messages, "perplexity_research");
      const result = await performAgentResponse(
        messages,
        RESEARCH_PRESET,
        serviceOrigin,
        undefined,
        buildHooks(extra),
        serverOptions?.apiKey,
      );
      return {
        content: [{ type: "text" as const, text: result }],
        structuredContent: { response: result },
      };
    }
  );

  server.registerTool(
    "perplexity_reason",
    {
      title: "Advanced Reasoning",
      description: "Analyze a question using step-by-step reasoning with web grounding (Perplexity Agent API, " + REASON_PRESET + " effort level). " +
        "Best for: math, logic, comparisons, complex arguments, and tasks requiring chain-of-thought. " +
        "Returns a reasoned response with numbered citations. " +
        "Supports filtering by recency (hour/day/week/month/year), domain restrictions, and search token budgets. " +
        "For quick factual questions, use perplexity_ask instead. " +
        "For comprehensive multi-source research, use perplexity_research instead.",
      inputSchema: askAndReasonInputSchema as any,
      outputSchema: responseOutputSchema as any,
      annotations: {
        readOnlyHint: true,
        openWorldHint: true,
        idempotentHint: false,
        destructiveHint: false,
      },
    },
    async (args: any, extra: any) => {
      const { messages, search_recency_filter, search_domain_filter, search_context_size, max_tokens, max_tokens_per_page } = args as {
        messages: Message[];
        search_recency_filter?: "hour" | "day" | "week" | "month" | "year";
        search_domain_filter?: string[];
        search_context_size?: "low" | "medium" | "high";
        max_tokens?: number;
        max_tokens_per_page?: number;
      };
      validateMessages(messages, "perplexity_reason");
      const options = {
        ...(search_recency_filter && { search_recency_filter }),
        ...(search_domain_filter && { search_domain_filter }),
        ...(search_context_size && { search_context_size }),
        ...(max_tokens !== undefined && { max_tokens }),
        ...(max_tokens_per_page !== undefined && { max_tokens_per_page }),
      };
      const result = await performAgentResponse(
        messages,
        REASON_PRESET,
        serviceOrigin,
        Object.keys(options).length > 0 ? options : undefined,
        buildHooks(extra),
        serverOptions?.apiKey,
      );
      return {
        content: [{ type: "text" as const, text: result }],
        structuredContent: { response: result },
      };
    }
  );

  const searchInputSchema = {
    query: z.union([z.string(), z.array(z.string()).min(1).max(5)])
      .describe("Search query string, or an array of 1-5 query strings. max_results applies to the combined results of all queries."),
    max_results: z.number().int().min(1).max(50).optional()
      .describe("Maximum number of results to return (1-20 for 'web' and 'fast', 1-50 for 'people', default: 10)"),
    max_tokens_per_page: z.number().int().min(1).max(1_000_000).optional()
      .describe("Maximum tokens to extract per webpage (1-1000000, default: 1024)"),
    country: z.string().optional()
      .describe("ISO 3166-1 alpha-2 country code for regional results (e.g., 'US', 'GB')"),
    latitude: z.number().min(-90).max(90).optional()
      .describe("Latitude in degrees (-90 to 90). Send latitude and longitude together."),
    longitude: z.number().min(-180).max(180).optional()
      .describe("Longitude in degrees (-180 to 180). Send latitude and longitude together."),
    search_recency_filter: searchRecencyFilterField,
    search_domain_filter: searchDomainFilterField,
    search_type: z.enum(["web", "fast", "people"]).optional()
      .describe("Search backend. 'web' (default) is the standard web search. 'fast' is lower latency and lower cost; prefer it for routine lookups inside agent loops, and keep 'web' for rare or ambiguous questions. 'people' searches for people and allows max_results up to 50."),
    search_language_filter: z.array(z.string().length(2)).max(20).optional()
      .describe("Return results in these languages, as ISO 639-1 codes (e.g., ['en', 'fr']). Up to 20 codes."),
    search_after_date_filter: z.string().optional()
      .describe("Return results published after this date (MM/DD/YYYY, e.g., '01/31/2026')"),
    search_before_date_filter: z.string().optional()
      .describe("Return results published before this date (MM/DD/YYYY)"),
    last_updated_after_filter: z.string().optional()
      .describe("Return results updated after this date (MM/DD/YYYY)"),
    last_updated_before_filter: z.string().optional()
      .describe("Return results updated before this date (MM/DD/YYYY)"),
    snapshot_as_of: z.string().optional()
      .describe("Search the web as of this RFC 3339 time with a time zone (e.g., '2026-11-01T00:00:00Z'). Use a time in the past 365 days. Cannot be combined with search_recency_filter, the date filters, or search_type 'people'."),
    display_server_time: z.boolean().optional()
      .describe("When true, the results end with the server processing time"),
  };

  const searchOutputSchema = {
    results: z.string().describe("Formatted search results, each with title, URL, snippet, and date"),
  };

  server.registerTool(
    "perplexity_search",
    {
      title: "Search the Web",
      description: "Search the web and return a ranked list of results with titles, URLs, snippets, and dates. " +
        "Best for: finding specific URLs, checking recent news, verifying facts, discovering sources. " +
        "Returns formatted results (title, URL, snippet, date) with no AI synthesis. " +
        "Supports recency, date, and language filters, domain restrictions, people search, multiple queries in one call, and a lower-latency fast search mode. " +
        "For AI-generated answers with citations, use perplexity_ask instead.",
      inputSchema: searchInputSchema as any,
      outputSchema: searchOutputSchema as any,
      annotations: {
        readOnlyHint: true,
        openWorldHint: true,
        idempotentHint: false,
        destructiveHint: false,
      },
    },
    async (args: any) => {
      const {
        query, max_results, max_tokens_per_page, country, latitude, longitude, search_recency_filter, search_domain_filter, search_type,
        search_language_filter, search_after_date_filter, search_before_date_filter,
        last_updated_after_filter, last_updated_before_filter, snapshot_as_of, display_server_time,
      } = args as {
        query: string | string[];
        max_results?: number;
        max_tokens_per_page?: number;
        country?: string;
        search_recency_filter?: "hour" | "day" | "week" | "month" | "year";
        search_domain_filter?: string[];
        search_type?: SearchType;
      } & Omit<SearchOptions, "search_recency_filter" | "search_domain_filter" | "search_type">;
      const maxResults = typeof max_results === "number" ? max_results : 10;
      const maxTokensPerPage = typeof max_tokens_per_page === "number" ? max_tokens_per_page : 1024;
      const countryCode = typeof country === "string" ? country : undefined;
      const filters: SearchOptions = {
        ...(latitude !== undefined && { latitude }),
        ...(longitude !== undefined && { longitude }),
        ...(search_recency_filter && { search_recency_filter }),
        ...(search_domain_filter && { search_domain_filter }),
        ...(search_type && { search_type }),
        ...(search_language_filter && { search_language_filter }),
        ...(search_after_date_filter !== undefined && { search_after_date_filter }),
        ...(search_before_date_filter !== undefined && { search_before_date_filter }),
        ...(last_updated_after_filter !== undefined && { last_updated_after_filter }),
        ...(last_updated_before_filter !== undefined && { last_updated_before_filter }),
        ...(snapshot_as_of !== undefined && { snapshot_as_of }),
        ...(display_server_time !== undefined && { display_server_time }),
      };

      const result = await performSearch(query, maxResults, maxTokensPerPage, countryCode, filters, serviceOrigin, serverOptions?.apiKey);
      return {
        content: [{ type: "text" as const, text: result }],
        structuredContent: { results: result },
      };
    }
  );

  // The input schema is the request body of POST /v1/context: same names,
  // nesting, and ranges. It is strict at every level because the API rejects
  // unknown parameters. Rules between parameters are left to the API.
  const contextInputSchema = z.object({
    urls: z.array(z.string()).min(1).max(50)
      .describe("http or https URLs to fetch (1-50). Each URL gets its own result and status."),
    formats: z.array(z.enum(["markdown", "html", "links", "highlights"])).optional()
      .describe("What to return for each page (default: ['markdown']). Every result with status ok or not_modified includes metadata, so do not list it; pass [] for metadata only. 'highlights' also requires the highlights object."),
    highlights: z.object({
      query: z.string()
        .describe("What to look for in each page (1-1024 characters)"),
      max_tokens_per_url: z.number().int().min(1).max(32768).optional()
        .describe("Maximum length of each page's highlights in tokens (1-32768, default: 1024). The query and all subqueries share this budget."),
      subqueries: z.array(z.string()).max(4).optional()
        .describe("Up to 4 more things to find in each page (1-1024 characters each). query still picks the parts of each page that highlights come from; subqueries help choose the passages kept inside those parts."),
    }).strict().optional()
      .describe("Settings for the 'highlights' format. Whenever you set this, also set formats to include 'highlights' (e.g., formats: ['highlights']). A request that sets highlights fails if formats is omitted or does not include 'highlights'."),
    markdown: z.object({
      inline_links: z.boolean().optional()
        .describe("When true, links in the Markdown are written as [text](absolute URL) instead of only their text (default: false). Cannot be combined with snapshot_as_of."),
    }).strict().optional()
      .describe("Settings for the 'markdown' format. Allowed only when formats includes 'markdown' or is omitted."),
    if_modified_since: z.string().optional()
      .describe("A metadata last_modified value from an earlier result, in IMF-fixdate form (e.g., 'Thu, 03 Dec 1992 08:37:20 GMT'). Requires exactly one URL and max_age_seconds 0. A page that has not changed returns status not_modified and no content."),
    max_age_seconds: z.number().int().min(0).max(63072000).optional()
      .describe("Maximum age in seconds of a stored copy to accept (0-63072000, default: 172800). 0 always fetches the page live. Cannot be combined with snapshot_as_of."),
    cache_only: z.boolean().optional()
      .describe("When true, read only stored copies and never fetch live (default: false). A URL with no stored copy returns status no_content. Requires max_age_seconds above 0. Cannot be combined with snapshot_as_of."),
    snapshot_as_of: z.string().optional()
      .describe("Return each page as stored at or before this RFC 3339 time with a time zone (e.g., '2026-11-01T00:00:00Z'). Must not be in the future or more than 365 days ago. Never fetches live. Cannot be combined with max_age_seconds, cache_only, or if_modified_since."),
    timeout_ms: z.number().int().min(1000).max(120000).optional()
      .describe("Time budget for the whole request, including highlights and criteria (1,000 to 120,000 ms, default: 120,000). Highlights, criteria or snapshot_as_of may require a higher minimum. A budget below the minimum returns HTTP 400. A page that times out during fetching returns status crawl_timeout."),
    // Zod drops a record key named __proto__, so the question would not reach
    // the API. Reject it instead of sending a different request.
    criteria: z.record(z.string().refine((id) => id !== "__proto__", "'__proto__' cannot be used as a question ID in this tool"), z.object({
      type: z.enum(["noul"])
        .describe("Question type. Always 'noul'."),
      instructions: z.string()
        .describe("The yes or no question to answer, or the statement to check (1-1000 characters)"),
      criteria: z.object({
        true: z.string().optional()
          .describe("What makes the answer true (1-500 characters)"),
        false: z.string().optional()
          .describe("What makes the answer false (1-500 characters)"),
      }).strict().optional()
        .describe("Optional descriptions of what makes the answer true and what makes it false"),
    }).strict()).optional()
      .describe("Yes or no questions to score each page with (1-5 questions). An object keyed by question ID. Each value is an object with type 'noul', the question in instructions, and optionally a nested criteria object that says what makes the answer true or false (e.g., {\"is_changelog\": {\"type\": \"noul\", \"instructions\": \"Is this page a product changelog?\", \"criteria\": {\"true\": \"The page lists dated releases.\", \"false\": \"The page is not a list of releases.\"}}}). IDs must match [A-Za-z0-9_-]{1,64}. 'query' is reserved, and this tool does not accept '__proto__'. Each answer is a probability of yes from 0 to 1. Scoring does not filter or reorder results."),
  }).strict();

  const contextOutputSchema = {
    results: z.string().describe("Formatted results in request order, each with URL, status, metadata, criteria answers, and the requested formats, followed by usage and the request ID"),
  };

  server.registerTool(
    "perplexity_context",
    {
      title: "Fetch Web Pages",
      description: "Fetch web pages by URL through the Perplexity Context API. " +
        "Best for: reading pages when you already have the URLs. " +
        "Returns Markdown by default. Can also return HTML, links, the passages most relevant to a query (highlights), and yes or no scores for your questions (criteria). Every result with status ok or not_modified includes page metadata. " +
        "Full pages can be long; to get specific facts, set formats to ['highlights'] and set highlights.query. " +
        "To find URLs, use perplexity_search instead.",
      inputSchema: contextInputSchema as any,
      outputSchema: contextOutputSchema as any,
      annotations: {
        readOnlyHint: true,
        openWorldHint: true,
        idempotentHint: false,
        destructiveHint: false,
      },
    },
    async (args: any, extra: any) => {
      const result = await performContext(args as ContextRequestBody, serviceOrigin, serverOptions?.apiKey, extra?.signal);
      return {
        content: [{ type: "text" as const, text: result }],
        structuredContent: { results: result },
      };
    }
  );

  advertiseJsonSchema202012(server.server);

  return server.server;
}

// The MCP TypeScript SDK stamps draft-07 on tools/list schemas
// (modelcontextprotocol/typescript-sdk#2084); 2020-12-only clients reject
// them. The schemas are valid under both dialects, so only the declared
// dialect needs rewriting. Remove once typescript-sdk#2085 ships.
const JSON_SCHEMA_2020_12 = "https://json-schema.org/draft/2020-12/schema";

function advertiseJsonSchema202012(server: McpServer["server"]) {
  type ListToolsHandler = (request: unknown, extra: unknown) => Promise<{
    tools: Array<{
      inputSchema?: { $schema?: string };
      outputSchema?: { $schema?: string };
    }>;
  }>;
  // _requestHandlers is private SDK state; goes away with this shim.
  const handlers = (server as unknown as {
    _requestHandlers: Map<string, ListToolsHandler>;
  })._requestHandlers;
  const listTools = handlers.get("tools/list");
  if (!listTools) {
    return;
  }
  handlers.set("tools/list", async (request, extra) => {
    const result = await listTools(request, extra);
    for (const tool of result.tools ?? []) {
      if (tool.inputSchema?.$schema) {
        tool.inputSchema.$schema = JSON_SCHEMA_2020_12;
      }
      if (tool.outputSchema?.$schema) {
        tool.outputSchema.$schema = JSON_SCHEMA_2020_12;
      }
    }
    return result;
  });
}
