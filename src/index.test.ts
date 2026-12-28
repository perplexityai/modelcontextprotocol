import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import {
  formatContextResults,
  formatSearchResults,
  performAgentResponse,
  performContext,
  performSearch,
} from "./server.js";
import type { AgentOutputItem, AgentProgressUpdate } from "./types.js";

const AGENT_URL = "https://api.perplexity.ai/v1/agent";
const SEARCH_URL = "https://api.perplexity.ai/search";
const CONTEXT_URL = "https://api.perplexity.ai/v1/context";
const TEST_MESSAGES = [{ role: "user", content: "test question" }];

function encodeSse(events: Array<Record<string, unknown>>): Uint8Array {
  const payload =
    events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join("") +
    "data: [DONE]\n\n";
  return new TextEncoder().encode(payload);
}

function sseResponse(events: Array<Record<string, unknown>>): Response {
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(encodeSse(events));
      controller.close();
    },
  });
  return { ok: true, body: stream } as unknown as Response;
}

function completedEvent(
  text: string,
  extraOutput: AgentOutputItem[] = []
): Record<string, unknown> {
  return {
    type: "response.completed",
    response: {
      id: "resp_test",
      status: "completed",
      model: "test-model",
      output: [
        ...extraOutput,
        {
          type: "message",
          id: "msg_test",
          status: "completed",
          role: "assistant",
          content: [{ type: "output_text", text, annotations: [] }],
        },
      ],
    },
  };
}

describe("Perplexity MCP Server", () => {
  let originalFetch: typeof global.fetch;
  let originalTimeoutMs: string | undefined;

  beforeEach(() => {
    originalFetch = global.fetch;
    originalTimeoutMs = process.env.PERPLEXITY_TIMEOUT_MS;
  });

  afterEach(() => {
    global.fetch = originalFetch;
    if (originalTimeoutMs === undefined) {
      delete process.env.PERPLEXITY_TIMEOUT_MS;
    } else {
      process.env.PERPLEXITY_TIMEOUT_MS = originalTimeoutMs;
    }
    vi.restoreAllMocks();
  });

  describe("formatSearchResults", () => {
    it("should format search results correctly", () => {
      const mockData = {
        results: [
          {
            title: "Test Result 1",
            url: "https://example.com/1",
            snippet: "This is a test snippet",
            date: "2025-01-01",
          },
          {
            title: "Test Result 2",
            url: "https://example.com/2",
            snippet: "Another snippet",
          },
        ],
      };

      const formatted = formatSearchResults(mockData);

      expect(formatted).toContain("Found 2 search results");
      expect(formatted).toContain("Test Result 1");
      expect(formatted).toContain("https://example.com/1");
      expect(formatted).toContain("This is a test snippet");
      expect(formatted).toContain("Date: 2025-01-01");
      expect(formatted).toContain("Test Result 2");
    });

    it.each(["", "   "])("should use the URL as the heading for a blank title %j", (title) => {
      const url = "https://example.com/page";
      const formatted = formatSearchResults({ results: [{ title, url }] });
      expect(formatted).toContain(`1. **${url}**`);
    });

    it("should handle empty results", () => {
      const mockData = { results: [] };
      const formatted = formatSearchResults(mockData);
      expect(formatted).toContain("Found 0 search results");
    });

    it("should handle missing results array", () => {
      const mockData = {} as any;
      const formatted = formatSearchResults(mockData);
      expect(formatted).toBe("No search results found.");
    });
  });

  describe("performAgentResponse", () => {
    it("should send a streaming effort request and return the answer text", async () => {
      global.fetch = vi
        .fn()
        .mockResolvedValue(sseResponse([completedEvent("This is a test response")]));

      const result = await performAgentResponse(TEST_MESSAGES, "fast");

      expect(result).toBe("This is a test response");
      expect(global.fetch).toHaveBeenCalledWith(
        AGENT_URL,
        expect.objectContaining({
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: "Bearer test-api-key",
            "User-Agent": "perplexity-mcp/1.5.1",
            "X-Source": "pplx-mcp-server",
            "X-Pplx-Integration": "perplexity-mcp/1.5.1",
          },
          body: JSON.stringify({
            effort: "fast",
            input: [{ type: "message", role: "user", content: "test question" }],
            stream: true,
          }),
        })
      );
    });

    it("should append id-keyed citations from search results", async () => {
      const searchResults: AgentOutputItem = {
        type: "search_results",
        results: [
          { id: 1, url: "https://example.com/first" },
          { id: 2, url: "https://example.com/second" },
          { id: 3, url: "https://example.com/third" },
        ],
      };
      global.fetch = vi.fn().mockResolvedValue(
        sseResponse([
          completedEvent("Answer citing sources[3][1].", [searchResults]),
        ])
      );

      const result = await performAgentResponse(TEST_MESSAGES, "fast");

      expect(result).toContain("Answer citing sources[3][1].");
      expect(result).toContain(
        "\n\nCitations:\n[1] https://example.com/first\n[2] https://example.com/second\n[3] https://example.com/third\n"
      );
    });

    it("should map search options onto the web_search tool", async () => {
      global.fetch = vi
        .fn()
        .mockResolvedValue(sseResponse([completedEvent("ok")]));

      await performAgentResponse(TEST_MESSAGES, "fast", undefined, {
        search_recency_filter: "week",
        search_domain_filter: ["wikipedia.org", "-reddit.com"],
        search_context_size: "high",
      });

      const body = JSON.parse(
        (global.fetch as ReturnType<typeof vi.fn>).mock.calls[0][1].body as string
      );
      expect(body.tools).toEqual([
        {
          type: "web_search",
          filters: {
            search_recency_filter: "week",
            search_domain_filter: ["wikipedia.org", "-reddit.com"],
          },
          max_tokens: 8000,
          max_tokens_per_page: 2048,
        },
      ]);
    });

    it.each([
      ["low", 2000, 512],
      ["medium", 4000, 1024],
      ["high", 8000, 2048],
    ] as const)("should translate legacy %s into local token budgets", async (size, total, perPage) => {
      global.fetch = vi.fn().mockResolvedValue(sseResponse([completedEvent("ok")]));
      await performAgentResponse(TEST_MESSAGES, "medium", undefined, { search_context_size: size });
      const body = JSON.parse((global.fetch as ReturnType<typeof vi.fn>).mock.calls[0][1].body);
      expect(body.tools).toEqual([{ type: "web_search", max_tokens: total, max_tokens_per_page: perPage }]);
      expect(body.tools[0]).not.toHaveProperty("search_context_size");
    });

    it.each([
      [{ max_tokens: 6000 }, { max_tokens: 6000, max_tokens_per_page: 2048 }],
      [{ max_tokens_per_page: 1200 }, { max_tokens: 8000, max_tokens_per_page: 1200 }],
      [{ max_tokens: 6000, max_tokens_per_page: 1200 }, { max_tokens: 6000, max_tokens_per_page: 1200 }],
    ])("should prefer explicit budgets independently over legacy defaults", async (explicit, expected) => {
      global.fetch = vi.fn().mockResolvedValue(sseResponse([completedEvent("ok")]));
      await performAgentResponse(TEST_MESSAGES, "medium", undefined, { search_context_size: "high", ...explicit });
      const body = JSON.parse((global.fetch as ReturnType<typeof vi.fn>).mock.calls[0][1].body);
      expect(body.tools).toEqual([{ type: "web_search", ...expected }]);
    });

    it("should send only the supplied explicit budget without a legacy size", async () => {
      global.fetch = vi.fn().mockResolvedValue(sseResponse([completedEvent("ok")]));
      await performAgentResponse(TEST_MESSAGES, "fast", undefined, { max_tokens: 6000 });
      const body = JSON.parse((global.fetch as ReturnType<typeof vi.fn>).mock.calls[0][1].body);
      expect(body.tools).toEqual([{ type: "web_search", max_tokens: 6000 }]);
    });

    it("should omit the tools override for empty options", async () => {
      global.fetch = vi.fn().mockResolvedValue(sseResponse([completedEvent("ok")]));
      await performAgentResponse(TEST_MESSAGES, "medium", undefined, {});
      const body = JSON.parse((global.fetch as ReturnType<typeof vi.fn>).mock.calls[0][1].body);
      expect(body.tools).toBeUndefined();
    });

    it("should omit the tools override when no search options are set", async () => {
      global.fetch = vi
        .fn()
        .mockResolvedValue(sseResponse([completedEvent("ok")]));

      await performAgentResponse(TEST_MESSAGES, "medium");

      const body = JSON.parse(
        (global.fetch as ReturnType<typeof vi.fn>).mock.calls[0][1].body as string
      );
      expect(body.tools).toBeUndefined();
      expect(body.effort).toBe("medium");
      expect(body).not.toHaveProperty("preset");
    });

    it("should emit progress updates from reasoning events", async () => {
      global.fetch = vi.fn().mockResolvedValue(
        sseResponse([
          { type: "response.created", response: { id: "resp_test" } },
          {
            type: "response.reasoning.search_queries",
            queries: ["battery production", "solid state timeline"],
          },
          {
            type: "response.reasoning.search_results",
            results: [{ url: "https://example.com" }, { url: "https://example.org" }],
          },
          {
            type: "response.output_item.added",
            item: { type: "message" },
          },
          completedEvent("done"),
        ])
      );

      const updates: AgentProgressUpdate[] = [];
      const result = await performAgentResponse(
        TEST_MESSAGES,
        "medium",
        undefined,
        undefined,
        { onProgress: (update) => updates.push(update) }
      );

      expect(result).toBe("done");
      expect(updates.map((u) => u.message)).toEqual([
        "Searching: battery production | solid state timeline",
        "Reading 2 search results",
        "Writing answer",
      ]);
    });

    it("should cancel the server-side run when the request is aborted", async () => {
      const abortController = new AbortController();
      const cancelCalls: string[] = [];

      global.fetch = vi.fn().mockImplementation((url, options) => {
        if (String(url).includes("/cancel")) {
          cancelCalls.push(String(url));
          return Promise.resolve({
            ok: true,
            json: async () => ({ response_id: "resp_cancel", status: "cancelling" }),
          } as unknown as Response);
        }
        const signal = options?.signal as AbortSignal | undefined;
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(
              encodeSse([{ type: "response.created", response: { id: "resp_cancel" } }])
            );
            signal?.addEventListener("abort", () => {
              controller.error(
                new DOMException("The operation was aborted.", "AbortError")
              );
            });
          },
        });
        return Promise.resolve({ ok: true, body: stream } as unknown as Response);
      });

      const pending = performAgentResponse(TEST_MESSAGES, "medium", undefined, undefined, {
        signal: abortController.signal,
      });
      setTimeout(() => abortController.abort(), 20);

      await expect(pending).rejects.toThrow("Request cancelled");
      await vi.waitFor(() => {
        expect(cancelCalls).toEqual([
          "https://api.perplexity.ai/v1/agent/resp_cancel/cancel",
        ]);
      });
    });

    it("should surface stream failure events as errors", async () => {
      global.fetch = vi.fn().mockResolvedValue(
        sseResponse([
          { type: "response.created", response: { id: "resp_test" } },
          { type: "response.failed", error: { message: "model unavailable" } },
        ])
      );

      await expect(performAgentResponse(TEST_MESSAGES, "fast")).rejects.toThrow(
        "Perplexity API error: model unavailable"
      );
    });

    it("should return the partial answer of an incomplete response", async () => {
      const event = completedEvent("Partial answer");
      const response = event.response as Record<string, unknown>;
      global.fetch = vi.fn().mockResolvedValue(
        sseResponse([
          {
            type: "response.incomplete",
            response: { ...response, status: "incomplete", incomplete_details: { reason: "max_output_tokens" } },
          },
        ])
      );

      await expect(performAgentResponse(TEST_MESSAGES, "fast")).resolves.toBe(
        "Partial answer\n\n[The answer is incomplete. Reason: max_output_tokens]"
      );
    });

    it("should error when the stream ends without a completed response", async () => {
      global.fetch = vi.fn().mockResolvedValue(
        sseResponse([{ type: "response.created", response: { id: "resp_test" } }])
      );

      await expect(performAgentResponse(TEST_MESSAGES, "fast")).rejects.toThrow(
        "Agent stream ended without a completed response"
      );
    });

    it("should handle API errors", async () => {
      global.fetch = vi.fn().mockResolvedValue({
        ok: false,
        status: 401,
        statusText: "Unauthorized",
        text: async () => "Invalid API key",
      } as Response);

      await expect(performAgentResponse(TEST_MESSAGES, "fast")).rejects.toThrow(
        "Perplexity API error: 401 Unauthorized"
      );
    });

    it("should handle timeout errors", async () => {
      process.env.PERPLEXITY_TIMEOUT_MS = "100";

      global.fetch = vi.fn().mockImplementation((_url, options) => {
        return new Promise((resolve, reject) => {
          const signal = options?.signal as AbortSignal;

          if (signal) {
            signal.addEventListener("abort", () => {
              reject(new DOMException("The operation was aborted.", "AbortError"));
            });
          }

          setTimeout(() => {
            resolve(sseResponse([completedEvent("late")]));
          }, 200);
        });
      });

      await expect(performAgentResponse(TEST_MESSAGES, "fast")).rejects.toThrow(
        "Request timeout"
      );
    });

    it("should handle network errors", async () => {
      global.fetch = vi.fn().mockRejectedValue(new Error("Network failure"));

      await expect(performAgentResponse(TEST_MESSAGES, "fast")).rejects.toThrow(
        "Network error while calling Perplexity API"
      );
    });

    it("should time out a stalled stream and cancel the server-side run", async () => {
      process.env.PERPLEXITY_TIMEOUT_MS = "100";
      const cancelCalls: string[] = [];

      global.fetch = vi.fn().mockImplementation((url, options) => {
        if (String(url).includes("/cancel")) {
          cancelCalls.push(String(url));
          return Promise.resolve({
            ok: true,
            json: async () => ({ response_id: "resp_stall", status: "cancelling" }),
          } as unknown as Response);
        }
        const signal = options?.signal as AbortSignal | undefined;
        // Headers arrive immediately, then the stream stalls forever.
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(
              encodeSse([{ type: "response.created", response: { id: "resp_stall" } }])
            );
            signal?.addEventListener("abort", () => {
              controller.error(
                new DOMException("The operation was aborted.", "AbortError")
              );
            });
          },
        });
        return Promise.resolve({ ok: true, body: stream } as unknown as Response);
      });

      await expect(performAgentResponse(TEST_MESSAGES, "medium")).rejects.toThrow(
        "Request timeout"
      );
      await vi.waitFor(() => {
        expect(cancelCalls).toEqual([
          "https://api.perplexity.ai/v1/agent/resp_stall/cancel",
        ]);
      });
    });

    it("should use the provider key for the server-side cancel on timeout", async () => {
      process.env.PERPLEXITY_TIMEOUT_MS = "100";
      const authHeaders: string[] = [];

      global.fetch = vi.fn().mockImplementation((url, options) => {
        authHeaders.push(
          (options?.headers as Record<string, string>)["Authorization"]
        );
        if (String(url).includes("/cancel")) {
          return Promise.resolve({ ok: true, json: async () => ({}) } as unknown as Response);
        }
        const signal = options?.signal as AbortSignal | undefined;
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(
              encodeSse([{ type: "response.created", response: { id: "resp_stall" } }])
            );
            signal?.addEventListener("abort", () => {
              controller.error(
                new DOMException("The operation was aborted.", "AbortError")
              );
            });
          },
        });
        return Promise.resolve({ ok: true, body: stream } as unknown as Response);
      });

      await expect(
        performAgentResponse(TEST_MESSAGES, "medium", undefined, undefined, undefined, () => "pplx-tenant-cancel")
      ).rejects.toThrow("Request timeout");
      await vi.waitFor(() => expect(authHeaders).toHaveLength(2));
      // Both the original call and the fire-and-forget cancel carry the provider key.
      expect(authHeaders).toEqual(["Bearer pplx-tenant-cancel", "Bearer pplx-tenant-cancel"]);
    });

    it("should return the answer when the stream stays open after completion", async () => {
      process.env.PERPLEXITY_TIMEOUT_MS = "100";
      const cancelCalls: string[] = [];

      global.fetch = vi.fn().mockImplementation((url) => {
        if (String(url).includes("/cancel")) {
          cancelCalls.push(String(url));
          return Promise.resolve({ ok: true, json: async () => ({}) } as unknown as Response);
        }
        // Terminal event arrives immediately, but the connection never closes
        // (e.g. an intermediary holding the socket open).
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(encodeSse([completedEvent("late close")]));
          },
        });
        return Promise.resolve({ ok: true, body: stream } as unknown as Response);
      });

      const result = await performAgentResponse(TEST_MESSAGES, "fast");

      expect(result).toBe("late close");
      expect(cancelCalls).toEqual([]);
    });

    it("should surface a failure event even if the stream never closes", async () => {
      process.env.PERPLEXITY_TIMEOUT_MS = "100";

      global.fetch = vi.fn().mockImplementation(() => {
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(
              encodeSse([
                { type: "response.created", response: { id: "resp_fail" } },
                { type: "response.failed", error: { message: "model unavailable" } },
              ])
            );
          },
        });
        return Promise.resolve({ ok: true, body: stream } as unknown as Response);
      });

      await expect(performAgentResponse(TEST_MESSAGES, "fast")).rejects.toThrow(
        "Perplexity API error: model unavailable"
      );
    });

    it("should wrap mid-stream connection failures as network errors", async () => {
      global.fetch = vi.fn().mockImplementation(() => {
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(
              encodeSse([{ type: "response.created", response: { id: "resp_drop" } }])
            );
            controller.error(new TypeError("terminated"));
          },
        });
        return Promise.resolve({ ok: true, body: stream } as unknown as Response);
      });

      await expect(performAgentResponse(TEST_MESSAGES, "fast")).rejects.toThrow(
        "Network error while streaming from Perplexity API"
      );
    });

    it("should tolerate null fields anywhere in the response", async () => {
      const searchResults: AgentOutputItem = {
        type: "search_results",
        results: [
          { id: null, url: null },
          { id: 2, url: "https://example.com/real", title: null, date: null },
        ],
      };
      const completed = completedEvent("Answer.", [searchResults]) as any;
      completed.response.id = null;
      completed.response.status = null;
      completed.response.model = null;
      global.fetch = vi.fn().mockResolvedValue(sseResponse([completed]));

      const result = await performAgentResponse(TEST_MESSAGES, "fast");

      expect(result).toContain("Answer.");
      expect(result).toContain("[2] https://example.com/real");
    });

    it("should wrap schema errors from a malformed completed response", async () => {
      global.fetch = vi.fn().mockResolvedValue(
        sseResponse([
          { type: "response.completed", response: { id: "resp_bad", output: "not-an-array" } },
        ])
      );

      await expect(performAgentResponse(TEST_MESSAGES, "fast")).rejects.toThrow(
        "Invalid response from Perplexity Agent API"
      );
    });

    it("should honor PERPLEXITY_BASE_URL on the agent path", async () => {
      vi.resetModules();
      process.env.PERPLEXITY_BASE_URL = "https://proxy.example.com";
      try {
        const serverModule = await import("./server.js");
        global.fetch = vi
          .fn()
          .mockResolvedValue(sseResponse([completedEvent("ok")]));

        await serverModule.performAgentResponse(TEST_MESSAGES, "fast");

        expect(global.fetch).toHaveBeenCalledWith(
          "https://proxy.example.com/v1/agent",
          expect.anything()
        );
      } finally {
        delete process.env.PERPLEXITY_BASE_URL;
        vi.resetModules();
      }
    });

    it("should keep PERPLEXITY_BASE_URL path and query on the agent path", async () => {
      vi.resetModules();
      process.env.PERPLEXITY_BASE_URL = "https://proxy.example.com/api/?key=x";
      try {
        const serverModule = await import("./server.js");
        global.fetch = vi
          .fn()
          .mockResolvedValue(sseResponse([completedEvent("ok")]));

        await serverModule.performAgentResponse(TEST_MESSAGES, "fast");

        expect(global.fetch).toHaveBeenCalledWith(
          "https://proxy.example.com/api/v1/agent?key=x",
          expect.anything()
        );
      } finally {
        delete process.env.PERPLEXITY_BASE_URL;
        vi.resetModules();
      }
    });

    it("should skip malformed stream chunks and still complete", async () => {
      const payload =
        "data: this-is-not-json\n\n" +
        `data: ${JSON.stringify(completedEvent("recovered"))}\n\n` +
        "data: [DONE]\n\n";
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode(payload));
          controller.close();
        },
      });
      global.fetch = vi
        .fn()
        .mockResolvedValue({ ok: true, body: stream } as unknown as Response);

      const result = await performAgentResponse(TEST_MESSAGES, "fast");
      expect(result).toBe("recovered");
    });

    it("should decode multi-byte characters split across stream chunks", async () => {
      const payload = encodeSse([completedEvent("Response with émojis 🎉 and unicode ñ")]);
      // Split inside the 4-byte emoji to exercise the stateful decoder.
      const splitAt = payload.findIndex((_, i) => payload[i] === 0xf0) + 2;
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(payload.slice(0, splitAt));
          controller.enqueue(payload.slice(splitAt));
          controller.close();
        },
      });
      global.fetch = vi
        .fn()
        .mockResolvedValue({ ok: true, body: stream } as unknown as Response);

      const result = await performAgentResponse(TEST_MESSAGES, "fast");

      expect(result).toBe("Response with émojis 🎉 and unicode ñ");
    });

    it("should pass through multi-turn conversations", async () => {
      global.fetch = vi
        .fn()
        .mockResolvedValue(sseResponse([completedEvent("ok")]));

      const conversation = [
        { role: "system", content: "Be terse." },
        { role: "user", content: "First question" },
        { role: "assistant", content: "First answer" },
        { role: "user", content: "Follow-up" },
      ];
      await performAgentResponse(conversation, "fast");

      const body = JSON.parse(
        (global.fetch as ReturnType<typeof vi.fn>).mock.calls[0][1].body as string
      );
      expect(body.input).toEqual(
        conversation.map((message) => ({ type: "message", ...message }))
      );
    });
  });

  describe("performSearch", () => {
    it("should accept nullable dates and preserve last_updated through parsing", async () => {
      global.fetch = vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({
          id: "search_dates",
          results: [
            { title: "Updated", url: "https://example.com/updated", snippet: "text",
              date: null, last_updated: "2026-10-12" },
            { title: "Published", url: "https://example.com/published", snippet: "text",
              date: "2026-10-11", last_updated: null },
            { title: "Undated", url: "https://example.com/undated", snippet: "text" },
            { title: "Unknown", url: "https://example.com/unknown", snippet: "text",
              date: null, last_updated: null },
          ],
        }),
      } as Response);

      const result = await performSearch("test dates");

      expect(result).toContain("Found 4 search results");
      expect(result).toContain("Last updated: 2026-10-12");
      expect(result).toContain("Date: 2026-10-11");
      expect(result.match(/Date:/g)).toHaveLength(1);
      expect(result.match(/Last updated:/g)).toHaveLength(1);
      expect(result).not.toContain("null");
      expect(result).not.toContain("undefined");
    });

    it.each(["date", "last_updated"])("should reject non-string %s values", async (field) => {
      global.fetch = vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({
          results: [{ title: "Invalid", url: "https://example.com", snippet: "text", [field]: 123 }],
        }),
      } as Response);

      await expect(performSearch("invalid dates")).rejects.toThrow(
        "Failed to parse JSON response from Perplexity Search API"
      );
    });

    it("should successfully perform search", async () => {
      const mockResponse = {
        results: [
          {
            title: "Search Result",
            url: "https://example.com",
            snippet: "Test snippet",
          },
        ],
      };

      global.fetch = vi.fn().mockResolvedValue({
        ok: true,
        json: async () => mockResponse,
      } as Response);

      const result = await performSearch("test query", 10, 1024);

      expect(result).toContain("Found 1 search results");
      expect(result).toContain("Search Result");
      expect(global.fetch).toHaveBeenCalledWith(
        SEARCH_URL,
        expect.objectContaining({
          method: "POST",
          headers: expect.objectContaining({
            "Content-Type": "application/json",
            Authorization: "Bearer test-api-key",
          }),
          body: JSON.stringify({
            query: "test query",
            max_results: 10,
            max_tokens_per_page: 1024,
          }),
        })
      );
    });

    it("should include country parameter when provided", async () => {
      const mockResponse = { results: [] };

      global.fetch = vi.fn().mockResolvedValue({
        ok: true,
        json: async () => mockResponse,
      } as Response);

      await performSearch("test", 10, 1024, "US");

      expect(global.fetch).toHaveBeenCalledWith(
        SEARCH_URL,
        expect.objectContaining({
          body: JSON.stringify({
            query: "test",
            max_results: 10,
            max_tokens_per_page: 1024,
            country: "US",
          }),
        })
      );
    });

    it("should send a query array and the Search API filters", async () => {
      global.fetch = vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({ results: [], server_time: "0.090s" }),
      } as Response);

      const result = await performSearch(["first query", "second query"], 30, 1, undefined, {
        search_type: "people",
        search_language_filter: ["en"],
        search_after_date_filter: "01/01/2026",
        search_before_date_filter: "12/01/2026",
        last_updated_after_filter: "02/01/2026",
        last_updated_before_filter: "12/10/2026",
        snapshot_as_of: "2026-11-01T00:00:00Z",
        display_server_time: true,
      });

      expect(result).toContain("Server time: 0.090s");
      expect(global.fetch).toHaveBeenCalledWith(
        SEARCH_URL,
        expect.objectContaining({
          body: JSON.stringify({
            query: ["first query", "second query"],
            max_results: 30,
            max_tokens_per_page: 1,
            search_type: "people",
            search_language_filter: ["en"],
            search_after_date_filter: "01/01/2026",
            search_before_date_filter: "12/01/2026",
            last_updated_after_filter: "02/01/2026",
            last_updated_before_filter: "12/10/2026",
            snapshot_as_of: "2026-11-01T00:00:00Z",
            display_server_time: true,
          }),
        })
      );
    });

    it("should handle search API errors", async () => {
      global.fetch = vi.fn().mockResolvedValue({
        ok: false,
        status: 500,
        statusText: "Internal Server Error",
        text: async () => "Server error",
      } as Response);

      await expect(performSearch("test")).rejects.toThrow(
        "Perplexity API error: 500 Internal Server Error"
      );
    });

    it("should wrap malformed search responses", async () => {
      global.fetch = vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({ results: "not-an-array" }),
      } as Response);

      await expect(performSearch("test")).rejects.toThrow(
        "Failed to parse JSON response from Perplexity Search API"
      );
    });

    it("should handle error text parse failures", async () => {
      global.fetch = vi.fn().mockResolvedValue({
        ok: false,
        status: 500,
        statusText: "Internal Server Error",
        text: async () => {
          throw new Error("Cannot read error");
        },
      } as unknown as Response);

      await expect(performSearch("test")).rejects.toThrow(
        "Unable to parse error response"
      );
    });
  });

  describe("timeout while reading a JSON response body", () => {
    // Headers arrive at once, then the body never finishes: the body read must
    // still be bounded by PERPLEXITY_TIMEOUT_MS (and torn down by an abort).
    function stalledBodyFetch(status = 200) {
      return vi.fn().mockImplementation((_url, options) => {
        const signal = options?.signal as AbortSignal | undefined;
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new TextEncoder().encode('{"results": ['));
            signal?.addEventListener("abort", () => {
              controller.error(new DOMException("The operation was aborted.", "AbortError"));
            });
          },
        });
        return Promise.resolve(new Response(stream, { status }));
      });
    }

    it("should time out perplexity_search when the body stalls", async () => {
      process.env.PERPLEXITY_TIMEOUT_MS = "100";
      global.fetch = stalledBodyFetch();

      await expect(performSearch("stalled body")).rejects.toThrow("Request timeout");
    });

    it("should time out perplexity_context when the body stalls", async () => {
      process.env.PERPLEXITY_TIMEOUT_MS = "100";
      global.fetch = stalledBodyFetch();

      await expect(performContext({ urls: ["https://example.com"] })).rejects.toThrow(
        "Request timeout"
      );
    });

    it("should stop reading a stalled context body when the caller aborts", async () => {
      process.env.PERPLEXITY_TIMEOUT_MS = "60000";
      global.fetch = stalledBodyFetch();
      const abortController = new AbortController();
      setTimeout(() => abortController.abort(), 20);

      await expect(
        performContext({ urls: ["https://example.com"] }, undefined, undefined, abortController.signal)
      ).rejects.toThrow(/abort/i);
    });

    it("should keep the caller's abort when a stalled error body is cancelled", async () => {
      process.env.PERPLEXITY_TIMEOUT_MS = "60000";
      global.fetch = stalledBodyFetch(429);
      const abortController = new AbortController();
      setTimeout(() => abortController.abort(), 20);

      await expect(
        performContext({ urls: ["https://example.com"] }, undefined, undefined, abortController.signal)
      ).rejects.toMatchObject({ name: "AbortError" });
    });
  });

  describe("performContext", () => {
    const okResponse = {
      request_id: "req_test",
      results: [{ url: "https://example.com", status: { type: "ok", status_code: 200 } }],
      usage: { fetched_urls: 1, cost: { total_cost: 0.001, currency: "USD" } },
    };

    it("should send every Context API parameter unchanged", async () => {
      const request = {
        urls: ["https://example.com/a", "https://example.com/b"],
        formats: ["markdown", "html", "links", "highlights"] as const,
        highlights: { query: "pricing", max_tokens_per_url: 64, subqueries: ["plans"] },
        markdown: { inline_links: true },
        if_modified_since: "Thu, 03 Dec 1992 08:37:20 GMT",
        max_age_seconds: 0,
        cache_only: false,
        snapshot_as_of: "2026-11-01T00:00:00Z",
        timeout_ms: 120000,
        criteria: {
          is_docs: {
            type: "noul" as const,
            instructions: "Is this page documentation?",
            criteria: { true: "It documents an API.", false: "It is marketing." },
          },
        },
      };
      global.fetch = vi.fn().mockResolvedValue({
        ok: true,
        json: async () => okResponse,
      } as Response);

      await performContext({ ...request, formats: [...request.formats] });

      expect(global.fetch).toHaveBeenCalledWith(
        CONTEXT_URL,
        expect.objectContaining({
          method: "POST",
          headers: expect.objectContaining({
            "Content-Type": "application/json",
            Authorization: "Bearer test-api-key",
          }),
          body: JSON.stringify(request),
        })
      );
    });

    it("should send no parameter that is not set and keep falsy values", async () => {
      global.fetch = vi.fn().mockResolvedValue({
        ok: true,
        json: async () => okResponse,
      } as Response);

      await performContext({ urls: ["https://example.com"] });
      await performContext({ urls: ["https://example.com"], formats: [], max_age_seconds: 0, cache_only: false });

      const bodies = (global.fetch as ReturnType<typeof vi.fn>).mock.calls.map(
        (call) => call[1].body as string
      );
      expect(bodies[0]).toBe(JSON.stringify({ urls: ["https://example.com"] }));
      expect(bodies[1]).toBe(
        JSON.stringify({ urls: ["https://example.com"], formats: [], max_age_seconds: 0, cache_only: false })
      );
    });

    it("should pass Context API errors through", async () => {
      global.fetch = vi.fn().mockResolvedValue({
        ok: false,
        status: 400,
        statusText: "Bad Request",
        text: async () => '{"error":{"message":"highlights is required when formats has highlights"}}',
      } as Response);

      await expect(
        performContext({ urls: ["https://example.com"], formats: ["highlights"] })
      ).rejects.toThrow(
        'Perplexity API error: 400 Bad Request\n{"error":{"message":"highlights is required when formats has highlights"}}'
      );
    });

    it("should wrap malformed context responses", async () => {
      global.fetch = vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({ results: [{ url: "https://example.com" }] }),
      } as Response);

      await expect(performContext({ urls: ["https://example.com"] })).rejects.toThrow(
        "Failed to parse JSON response from Perplexity Context API"
      );
    });

    it("should keep metadata keys and status values the schema does not name", async () => {
      global.fetch = vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({
          request_id: "req_open",
          results: [
            {
              url: "https://example.com",
              status: { type: "ok", status_code: 200 },
              metadata: { source_url: "https://example.com/", "og:title": "Example", "og:image": ["a.png", "b.png"] },
            },
            { url: "https://example.org", status: { type: "new_status" } },
          ],
          usage: { fetched_urls: 1, cost: { total_cost: 0.001, currency: "USD" } },
        }),
      } as Response);

      const result = await performContext({ urls: ["https://example.com", "https://example.org"], formats: [] });

      expect(result).toContain("og:title: Example");
      expect(result).toContain('og:image: ["a.png","b.png"]');
      expect(result).toContain("Status: new_status");
    });
  });

  describe("formatContextResults", () => {
    it("should print every response field", () => {
      const formatted = formatContextResults({
        request_id: "req_all",
        results: [
          {
            url: "https://example.com/page",
            status: { type: "ok", status_code: 200 },
            metadata: {
              source_url: "https://example.com/page",
              title: "Example Page",
              origin: "cached",
              fetched_at: "2026-11-19T21:26:30Z",
              last_modified: "Thu, 03 Dec 1992 08:37:20 GMT",
            },
            criteria: { is_docs: { type: "noul", noul: 0.9965497817551804 } },
            highlights: "A relevant passage.",
            markdown: "# Example Page\n\nBody text.",
            html: "<h1>Example Page</h1>",
            links: ["https://example.com/a", "https://example.com/b"],
          },
        ],
        usage: {
          fetched_urls: 1,
          cost: { total_cost: 0.00101, currency: "USD" },
          criteria: { input_tokens: 118 },
        },
      });

      expect(formatted).toBe(
        "Context results for 1 URL:\n\n" +
          "1. URL: https://example.com/page\n" +
          "   Status: ok\n" +
          "   Status code: 200\n" +
          "   Metadata:\n" +
          "     source_url: https://example.com/page\n" +
          "     title: Example Page\n" +
          "     origin: cached\n" +
          "     fetched_at: 2026-11-19T21:26:30Z\n" +
          "     last_modified: Thu, 03 Dec 1992 08:37:20 GMT\n" +
          "   Criteria:\n" +
          "     is_docs: noul 0.9965497817551804\n" +
          "   Highlights:\nA relevant passage.\n" +
          "   Markdown:\n# Example Page\n\nBody text.\n" +
          "   HTML:\n<h1>Example Page</h1>\n" +
          "   Links (2):\n" +
          "   - https://example.com/a\n" +
          "   - https://example.com/b\n" +
          "\n" +
          "Billed URLs: 1\n" +
          "Cost: 0.00101 USD\n" +
          "Criteria input tokens: 118\n" +
          "Request ID: req_all\n"
      );
    });

    it("should show a scoring failure next to a scored page", () => {
      const formatted = formatContextResults({
        results: [
          {
            url: "https://example.com/scored",
            status: { type: "ok" },
            criteria: { is_docs: { type: "noul", noul: 0.95 } },
          },
          {
            url: "https://example.com/unscored",
            status: { type: "transient_error", message: "Scoring failed." },
          },
        ],
      });

      expect(formatted).toContain("1. URL: https://example.com/scored\n   Status: ok\n   Criteria:\n     is_docs: noul 0.95\n");
      expect(formatted).toContain("2. URL: https://example.com/unscored\n   Status: transient_error\n   Message: Scoring failed.\n");
    });

    it("should render failed and partial results without leaking 'undefined' or 'null'", () => {
      const formatted = formatContextResults({
        results: [
          {
            url: "https://example.com/missing",
            status: { type: "crawl_failed", status_code: 404, message: "The page could not be fetched." },
          },
          { url: "not a url", status: { type: "invalid_url", status_code: null, message: null } },
          {
            url: "https://example.com/unscored",
            status: { type: "ok" },
            metadata: null,
            markdown: null,
            links: [],
            criteria: null,
          },
        ],
        usage: { fetched_urls: 1, cost: null, criteria: { input_tokens: 0 } },
      });

      expect(formatted).toContain("Status: crawl_failed\n   Status code: 404\n   Message: The page could not be fetched.\n");
      expect(formatted).toContain("2. URL: not a url\n   Status: invalid_url\n\n");
      expect(formatted).toContain("Links (0):");
      expect(formatted).toContain("Criteria input tokens: 0");
      expect(formatted).not.toContain("undefined");
      expect(formatted).not.toContain("null");
    });
  });

  describe("formatSearchResults Edge Cases", () => {
    it("should render partial results without leaking 'undefined'", () => {
      const mockData = {
        results: [
          { title: "Test", url: "https://example.com" },
          { title: "Test 2", url: "https://example.com/2", snippet: "snippet only" },
          { title: null, url: "https://example.com/3", date: "2025-01-01" },
        ],
      } as any;

      const formatted = formatSearchResults(mockData);

      expect(formatted).toContain("Found 3 search results");
      expect(formatted).toContain("snippet only");
      expect(formatted).toContain("Date: 2025-01-01");
      expect(formatted).not.toContain("undefined");
    });
  });
});
