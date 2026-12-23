import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { createPerplexityServer, ASK_PRESET, REASON_PRESET, RESEARCH_PRESET } from "./server.js";
import type { PerplexityServerOptions } from "./types.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import express from "express";
import cors from "cors";
import { Server } from "http";
import { readFileSync } from "node:fs";

function agentSseResponse(text: string): Response {
  const completed = {
    type: "response.completed",
    response: {
      id: "resp_transport_test",
      status: "completed",
      output: [
        {
          type: "search_results",
          results: [{ id: 1, url: "https://example.com/source" }],
        },
        {
          type: "message",
          id: "msg_1",
          status: "completed",
          role: "assistant",
          content: [{ type: "output_text", text, annotations: [] }],
        },
      ],
    },
  };
  const payload = `data: ${JSON.stringify(completed)}\n\ndata: [DONE]\n\n`;
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(payload));
      controller.close();
    },
  });
  return { ok: true, body: stream } as unknown as Response;
}

// The effort level is sent as `preset` until #163 renames the field to `effort`.
function sentEffort(body: Record<string, unknown>): unknown {
  return body.effort ?? body.preset;
}

async function connectInMemoryClient(serverOptions?: PerplexityServerOptions) {
  const server = createPerplexityServer(undefined, serverOptions);
  const client = new Client({ name: "test-client", version: "1.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([
    server.connect(serverTransport),
    client.connect(clientTransport),
  ]);
  return { client, server };
}

describe("Transport Integration Tests", () => {
  let originalFetch: typeof global.fetch;
  let originalEnv: NodeJS.ProcessEnv;

  beforeEach(() => {
    originalFetch = global.fetch;
    originalEnv = { ...process.env };
    process.env.PERPLEXITY_API_KEY = "test-api-key";
  });

  afterEach(() => {
    global.fetch = originalFetch;
    process.env = originalEnv;
    vi.restoreAllMocks();
  });

  describe("HTTP Transport", () => {
    let httpServer: Server;
    let app: express.Application;

    beforeEach(() => {
      app = express();
      app.use(cors({
        origin: "*",
        exposedHeaders: ["Mcp-Session-Id", "mcp-protocol-version"],
        allowedHeaders: ["Content-Type", "mcp-session-id"],
      }));
      app.use(express.json());
    });

    afterEach(async () => {
      if (httpServer) {
        await new Promise<void>((resolve) => {
          httpServer.close(() => resolve());
        });
      }
    });

    it("should handle HTTP MCP requests with real transport", async () => {
      // Set up proper MCP endpoint with real transport
      app.post("/mcp", async (req, res) => {
        try {
          const transport = new StreamableHTTPServerTransport({
            sessionIdGenerator: undefined,
            enableJsonResponse: true,
          });

          res.on("close", () => {
            transport.close();
          });

          const server = createPerplexityServer();
          await server.connect(transport);
          await transport.handleRequest(req, res, req.body);
        } catch (error) {
          console.error("Error handling MCP request:", error);
          if (!res.headersSent) {
            res.status(500).json({
              jsonrpc: "2.0",
              error: { code: -32603, message: "Internal server error" },
              id: null,
            });
          }
        }
      });

      httpServer = app.listen(0);
      const address = httpServer.address();
      const port = typeof address === 'object' && address ? address.port : 3000;

      // Make a real MCP tools/list request
      const response = await fetch(`http://localhost:${port}/mcp`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Accept": "application/json, text/event-stream",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/list",
          params: {}
        }),
      });

      expect(response.ok).toBe(true);
      const data = await response.json();
      
      // Verify proper MCP response structure
      expect(data.jsonrpc).toBe("2.0");
      expect(data.id).toBe(1);
      expect(data.result).toBeDefined();
      expect(data.result.tools).toBeDefined();
      expect(data.result.tools).toHaveLength(5);
      
      // Verify all five tools are present
      const toolNames = data.result.tools.map((t: { name: string }) => t.name);
      expect(toolNames).toContain("perplexity_ask");
      expect(toolNames).toContain("perplexity_research");
      expect(toolNames).toContain("perplexity_reason");
      expect(toolNames).toContain("perplexity_search");
      expect(toolNames).toContain("perplexity_context");
      
      // Verify tool schema structure
      expect(data.result.tools[0].inputSchema).toBeDefined();
      expect(data.result.tools[0].description).toBeDefined();
    });

    it("should handle tool calls via HTTP with real transport", async () => {
      // This test verifies the HTTP transport layer works correctly
      // Tool execution logic is already tested in index.test.ts
      
      // Set up proper MCP endpoint with real transport
      app.post("/mcp", async (req, res) => {
        try {
          const transport = new StreamableHTTPServerTransport({
            sessionIdGenerator: undefined,
            enableJsonResponse: true,
          });

          res.on("close", () => {
            transport.close();
          });

          const server = createPerplexityServer();
          await server.connect(transport);
          await transport.handleRequest(req, res, req.body);
        } catch (error) {
          console.error("Error handling tool call:", error);
          if (!res.headersSent) {
            res.status(500).json({
              jsonrpc: "2.0",
              error: { code: -32603, message: "Internal server error" },
              id: null,
            });
          }
        }
      });

      httpServer = app.listen(0);
      const address = httpServer.address();
      const port = typeof address === 'object' && address ? address.port : 3000;

      // Test with an invalid tool call to verify error handling
      const response = await fetch(`http://localhost:${port}/mcp`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Accept": "application/json, text/event-stream",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 2,
          method: "tools/call",
          params: {
            name: "nonexistent_tool",
            arguments: {}
          }
        }),
      });

      expect(response.ok).toBe(true); // MCP errors are 200 OK with error in body
      const data = await response.json();
      
      // Verify proper MCP error response structure
      expect(data).toBeDefined();
      expect(data.jsonrpc).toBe("2.0");
      expect(data.id).toBe(2);
      
      // McpServer returns tool errors as result.isError, not top-level error
      expect(data.result).toBeDefined();
      expect(data.result.isError).toBe(true);
      expect(data.result.content[0].text).toContain("not found");
    });

    it("should require proper Accept headers", async () => {
      app.post("/mcp", async (req, res) => {
        const transport = new StreamableHTTPServerTransport({
          sessionIdGenerator: undefined,
          enableJsonResponse: true,
        });

        try {
          const server = createPerplexityServer();
          await server.connect(transport);
          await transport.handleRequest(req, res, req.body);
        } catch (error) {
          res.status(406).json({
            jsonrpc: "2.0",
            error: { code: -32000, message: "Not Acceptable" },
            id: null,
          });
        }
      });

      httpServer = app.listen(0);
      const address = httpServer.address();
      const port = typeof address === 'object' && address ? address.port : 3000;

      // Test without proper Accept header
      const response = await fetch(`http://localhost:${port}/mcp`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          // Missing Accept header
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/list",
          params: {}
        }),
      });

      expect(response.status).toBe(406);
    });
  });

  describe("Backward Compatibility", () => {
    it("should advertise the package.json version to clients", async () => {
      const { client, server } = await connectInMemoryClient();
      try {
        const pkg = JSON.parse(
          readFileSync(new URL("../package.json", import.meta.url), "utf8")
        );
        expect(client.getServerVersion()?.version).toBe(pkg.version);
      } finally {
        await client.close();
        await server.close();
      }
    });

    it("should keep the historical response shape including the citations block", async () => {
      global.fetch = vi
        .fn()
        .mockResolvedValue(agentSseResponse("The answer[1]."));

      const { client, server } = await connectInMemoryClient();
      try {
        const result: any = await client.callTool({
          name: "perplexity_ask",
          arguments: { messages: [{ role: "user", content: "test" }] },
        });

        expect(result.isError).toBeFalsy();
        expect(result.content[0].type).toBe("text");
        expect(result.content[0].text).toContain("The answer[1].");
        expect(result.content[0].text).toContain(
          "\n\nCitations:\n[1] https://example.com/source"
        );
        expect(result.structuredContent.response).toBe(result.content[0].text);
      } finally {
        await client.close();
        await server.close();
      }
    });

    it.each(["perplexity_ask", "perplexity_reason", "perplexity_research"])(
      "should ignore removed legacy parameters on %s instead of rejecting them",
      async (tool) => {
        global.fetch = vi.fn().mockResolvedValue(agentSseResponse("ok"));

        const { client, server } = await connectInMemoryClient();
        try {
          const result: any = await client.callTool({
            name: tool,
            arguments: {
              messages: [{ role: "user", content: "test" }],
              strip_thinking: true,
              reasoning_effort: "high",
            },
          });

          expect(result.isError).toBeFalsy();
          const upstreamBody = JSON.parse(
            (global.fetch as ReturnType<typeof vi.fn>).mock.calls[0][1].body as string
          );
          expect(upstreamBody).not.toHaveProperty("strip_thinking");
          expect(upstreamBody).not.toHaveProperty("reasoning_effort");
        } finally {
          await client.close();
          await server.close();
        }
      }
    );

    it.each(["perplexity_ask", "perplexity_reason"])(
      "should advertise and forward explicit search budgets on %s", async (tool) => {
        global.fetch = vi.fn().mockResolvedValue(agentSseResponse("ok"));
        const { client, server } = await connectInMemoryClient();
        try {
          const listed = await client.listTools();
          const schema = listed.tools.find((item) => item.name === tool)!.inputSchema;
          expect(schema.properties).toHaveProperty("max_tokens");
          expect(schema.properties).toHaveProperty("max_tokens_per_page");
          const result = await client.callTool({
            name: tool,
            arguments: {
              messages: [{ role: "user", content: "test" }],
              search_context_size: "high",
              max_tokens: 6000,
              max_tokens_per_page: 1200,
            },
          });
          expect(result.isError).toBeFalsy();
          const body = JSON.parse((global.fetch as ReturnType<typeof vi.fn>).mock.calls[0][1].body);
          expect(body.tools).toEqual([{ type: "web_search", max_tokens: 6000, max_tokens_per_page: 1200 }]);
        } finally {
          await client.close();
          await server.close();
        }
      }
    );

    it.each(["perplexity_ask", "perplexity_reason"])("should accept Agent search budgets at their caps on %s", async (tool) => {
      global.fetch = vi.fn().mockResolvedValue(agentSseResponse("ok"));
      const { client, server } = await connectInMemoryClient();
      try {
        const result = await client.callTool({
          name: tool,
          arguments: { messages: [{ role: "user", content: "test" }], max_tokens: 120_000, max_tokens_per_page: 20_000 },
        });
        expect(result.isError).toBeFalsy();
        const body = JSON.parse((global.fetch as ReturnType<typeof vi.fn>).mock.calls[0][1].body);
        expect(body.tools).toEqual([{ type: "web_search", max_tokens: 120_000, max_tokens_per_page: 20_000 }]);
      } finally {
        await client.close();
        await server.close();
      }
    });

    it.each([["max_tokens", 120_001], ["max_tokens_per_page", 20_001]] as const)(
      "should reject Agent %s above its cap before calling the API", async (field, value) => {
        global.fetch = vi.fn().mockResolvedValue(agentSseResponse("ok"));
        const { client, server } = await connectInMemoryClient();
        try {
          for (const tool of ["perplexity_ask", "perplexity_reason"]) {
            const result = await client.callTool({
              name: tool,
              arguments: { messages: [{ role: "user", content: "test" }], [field]: value },
            });
            expect(result.isError).toBe(true);
          }
          expect(global.fetch).not.toHaveBeenCalled();
        } finally {
          await client.close();
          await server.close();
        }
      }
    );

    it.each([0, -1, 1.5, 1_000_001])("should reject invalid search budgets %s before calling the API", async (value) => {
      global.fetch = vi.fn();
      const { client, server } = await connectInMemoryClient();
      try {
        for (const field of ["max_tokens", "max_tokens_per_page"]) {
          const result = await client.callTool({
            name: "perplexity_ask",
            arguments: { messages: [{ role: "user", content: "test" }], [field]: value },
          });
          expect(result.isError).toBe(true);
        }
        expect(global.fetch).not.toHaveBeenCalled();
      } finally {
        await client.close();
        await server.close();
      }
    });

    it("should keep the search tool response shape", async () => {
      global.fetch = vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({
          results: [
            { title: "Result", url: "https://example.com", snippet: "snippet" },
          ],
        }),
      } as Response);

      const { client, server } = await connectInMemoryClient();
      try {
        const result: any = await client.callTool({
          name: "perplexity_search",
          arguments: { query: "test" },
        });

        expect(result.isError).toBeFalsy();
        expect(result.content[0].type).toBe("text");
        expect(result.content[0].text).toContain("Found 1 search results");
        expect(result.structuredContent.results).toBe(result.content[0].text);
      } finally {
        await client.close();
        await server.close();
      }
    });

    it("should keep the context tool response shape and forward the request body", async () => {
      global.fetch = vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({
          request_id: "req_transport",
          results: [
            { url: "https://example.com", status: { type: "ok", status_code: 200 }, highlights: "passage" },
          ],
          usage: { fetched_urls: 1, cost: { total_cost: 0.001, currency: "USD" } },
        }),
      } as Response);

      const { client, server } = await connectInMemoryClient();
      try {
        const args = {
          urls: ["https://example.com"],
          formats: ["highlights"],
          highlights: { query: "passage", max_tokens_per_url: 64 },
          max_age_seconds: 0,
        };
        const result: any = await client.callTool({ name: "perplexity_context", arguments: args });

        expect(result.isError).toBeFalsy();
        expect(result.content[0].type).toBe("text");
        expect(result.content[0].text).toContain("Context results for 1 URL:");
        expect(result.structuredContent.results).toBe(result.content[0].text);
        const [url, init] = (global.fetch as ReturnType<typeof vi.fn>).mock.calls[0];
        expect(url).toBe("https://api.perplexity.ai/v1/context");
        expect(JSON.parse(init.body as string)).toEqual(args);
      } finally {
        await client.close();
        await server.close();
      }
    });

    it.each([
      ["a top-level parameter", { urls: ["https://example.com"], not_a_field: true }, "not_a_field"],
      ["a highlights field", { urls: ["https://example.com"], highlights: { query: "q", extra: 1 } }, "extra"],
      ["a criteria question field", { urls: ["https://example.com"], criteria: { a: { type: "noul", instructions: "q", threshold: 0.5 } } }, "threshold"],
    ])("should reject %s the Context API does not have without calling it", async (_label, args, key) => {
      global.fetch = vi.fn();

      const { client, server } = await connectInMemoryClient();
      try {
        const result: any = await client.callTool({ name: "perplexity_context", arguments: args });

        expect(result.isError).toBe(true);
        expect(result.content[0].text).toContain(`Unrecognized key(s) in object: '${key}'`);
        expect(global.fetch).not.toHaveBeenCalled();
      } finally {
        await client.close();
        await server.close();
      }
    });

    it("should reject a criteria ID that Zod cannot keep instead of dropping the question", async () => {
      global.fetch = vi.fn();

      const { client, server } = await connectInMemoryClient();
      try {
        // JSON.parse makes __proto__ an own key, as it is on the wire.
        const args = JSON.parse(
          '{"urls":["https://example.com"],"criteria":{"a":{"type":"noul","instructions":"q"},"__proto__":{"type":"noul","instructions":"q"}}}'
        );
        const result: any = await client.callTool({ name: "perplexity_context", arguments: args });

        expect(result.isError).toBe(true);
        expect(result.content[0].text).toContain("'__proto__' cannot be used as a question ID in this tool");
        expect(global.fetch).not.toHaveBeenCalled();
      } finally {
        await client.close();
        await server.close();
      }
    });

    it("should abort the upstream context request when the client cancels the call", async () => {
      let upstreamSignal: AbortSignal | undefined;
      global.fetch = vi.fn().mockImplementation((_url, init: RequestInit) => {
        upstreamSignal = init.signal ?? undefined;
        return new Promise((_resolve, reject) => {
          init.signal!.addEventListener("abort", () => {
            reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
          });
        });
      });

      const { client, server } = await connectInMemoryClient();
      try {
        const cancel = new AbortController();
        const call = client.callTool(
          { name: "perplexity_context", arguments: { urls: ["https://example.com"] } },
          undefined,
          { signal: cancel.signal }
        );
        await vi.waitFor(() => expect(global.fetch).toHaveBeenCalled());
        cancel.abort();

        await expect(call).rejects.toThrow();
        await vi.waitFor(() => expect(upstreamSignal?.aborted).toBe(true));
      } finally {
        await client.close();
        await server.close();
      }
    });

    it("should use the configured API key provider instead of the env key", async () => {
      process.env.PERPLEXITY_API_KEY = "pplx-env-key-must-not-be-used";
      global.fetch = vi.fn().mockResolvedValue(agentSseResponse("tenant answer"));

      const { client, server } = await connectInMemoryClient({
        apiKey: () => "pplx-tenant-a",
      });
      try {
        const result: any = await client.callTool({
          name: "perplexity_ask",
          arguments: { messages: [{ role: "user", content: "test" }] },
        });

        expect(result.isError).toBeFalsy();
        const headers = (global.fetch as ReturnType<typeof vi.fn>).mock.calls[0][1]
          .headers as Record<string, string>;
        expect(headers["Authorization"]).toBe("Bearer pplx-tenant-a");
      } finally {
        await client.close();
        await server.close();
      }
    });

    it("should fail the call when the API key provider returns no key", async () => {
      process.env.PERPLEXITY_API_KEY = "pplx-env-key-must-not-be-used";
      global.fetch = vi.fn();

      const { client, server } = await connectInMemoryClient({
        apiKey: () => undefined,
      });
      try {
        const result: any = await client.callTool({
          name: "perplexity_ask",
          arguments: { messages: [{ role: "user", content: "test" }] },
        });

        expect(result.isError).toBe(true);
        expect(result.content[0].text).toContain("API key provider returned no key");
        expect(global.fetch).not.toHaveBeenCalled();
      } finally {
        await client.close();
        await server.close();
      }
    });

    it("should send the requested effort level for each Agent API tool", async () => {
      const levels = ["fast", "low", "medium", "high", "xhigh", "ultra"];
      for (const tool of ["perplexity_ask", "perplexity_reason", "perplexity_research"]) {
        for (const effort of levels) {
          global.fetch = vi.fn().mockResolvedValue(agentSseResponse("ok"));
          const { client, server } = await connectInMemoryClient();
          try {
            const result: any = await client.callTool({
              name: tool,
              arguments: { messages: [{ role: "user", content: "test" }], effort },
            });
            expect(result.isError).toBeFalsy();
            const upstreamBody = JSON.parse(
              (global.fetch as ReturnType<typeof vi.fn>).mock.calls[0][1].body as string
            );
            expect(sentEffort(upstreamBody)).toBe(effort);
            // Only the high effort level needs web_search listed to keep citations.
            expect(upstreamBody.tools).toEqual(effort === "high" ? [{ type: "web_search" }] : undefined);
          } finally {
            await client.close();
            await server.close();
          }
        }
      }
    });

    it("should reject an unknown effort level without calling the Agent API", async () => {
      global.fetch = vi.fn();
      const { client, server } = await connectInMemoryClient();
      try {
        const result: any = await client.callTool({
          name: "perplexity_research",
          arguments: { messages: [{ role: "user", content: "test" }], effort: "turbo" },
        });
        expect(result.isError).toBe(true);
        expect(result.content[0].text).toContain("Invalid enum value");
        expect(global.fetch).not.toHaveBeenCalled();
      } finally {
        await client.close();
        await server.close();
      }
    });

    it("should map research search options onto the web_search tool", async () => {
      global.fetch = vi.fn().mockResolvedValue(agentSseResponse("ok"));
      const { client, server } = await connectInMemoryClient();
      try {
        const result: any = await client.callTool({
          name: "perplexity_research",
          arguments: {
            messages: [{ role: "user", content: "test" }],
            effort: "ultra",
            search_recency_filter: "month",
            search_domain_filter: ["arxiv.org", "-reddit.com"],
            search_context_size: "high",
            max_tokens: 120000,
            max_tokens_per_page: 20000,
          },
        });
        expect(result.isError).toBeFalsy();
        const upstreamBody = JSON.parse(
          (global.fetch as ReturnType<typeof vi.fn>).mock.calls[0][1].body as string
        );
        expect(sentEffort(upstreamBody)).toBe("ultra");
        // search_context_size is not part of the research schema, so it is dropped.
        expect(upstreamBody.tools).toEqual([
          {
            type: "web_search",
            filters: { search_recency_filter: "month", search_domain_filter: ["arxiv.org", "-reddit.com"] },
            max_tokens: 120000,
            max_tokens_per_page: 20000,
          },
        ]);
      } finally {
        await client.close();
        await server.close();
      }
    });

    it.each([
      ["max_tokens", 120001, "Number must be less than or equal to 120000"],
      ["max_tokens_per_page", 20001, "Number must be less than or equal to 20000"],
    ])("should reject research %s above the Agent API limit", async (field, value, message) => {
      global.fetch = vi.fn();
      const { client, server } = await connectInMemoryClient();
      try {
        const result: any = await client.callTool({
          name: "perplexity_research",
          arguments: { messages: [{ role: "user", content: "test" }], [field]: value },
        });
        expect(result.isError).toBe(true);
        expect(result.content[0].text).toContain(message);
        expect(global.fetch).not.toHaveBeenCalled();
      } finally {
        await client.close();
        await server.close();
      }
    });

    it("should forward search filters to the search API request body", async () => {
      global.fetch = vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({ results: [] }),
      } as Response);

      const { client, server } = await connectInMemoryClient();
      try {
        const result: any = await client.callTool({
          name: "perplexity_search",
          arguments: {
            query: "test",
            search_recency_filter: "week",
            search_domain_filter: ["wikipedia.org", "-reddit.com"],
            search_type: "fast",
          },
        });

        expect(result.isError).toBeFalsy();
        const upstreamBody = JSON.parse(
          (global.fetch as ReturnType<typeof vi.fn>).mock.calls[0][1].body as string
        );
        expect(upstreamBody).toMatchObject({
          query: "test",
          search_recency_filter: "week",
          search_domain_filter: ["wikipedia.org", "-reddit.com"],
          search_type: "fast",
        });
      } finally {
        await client.close();
        await server.close();
      }
    });

    it.each([
      [
        "people search with the maximum result count and page budget",
        { query: ["staff engineer", "research scientist"], search_type: "people", max_results: 50, max_tokens_per_page: 1_000_000 },
        { query: ["staff engineer", "research scientist"], max_results: 50, max_tokens_per_page: 1_000_000, search_type: "people" },
      ],
      [
        "the language and date filters",
        {
          query: "test",
          max_tokens_per_page: 1,
          search_language_filter: ["en", "fr"],
          search_after_date_filter: "01/01/2026",
          search_before_date_filter: "12/01/2026",
          last_updated_after_filter: "02/01/2026",
          last_updated_before_filter: "12/10/2026",
          display_server_time: false,
        },
        {
          query: "test",
          max_results: 10,
          max_tokens_per_page: 1,
          search_language_filter: ["en", "fr"],
          search_after_date_filter: "01/01/2026",
          search_before_date_filter: "12/01/2026",
          last_updated_after_filter: "02/01/2026",
          last_updated_before_filter: "12/10/2026",
          display_server_time: false,
        },
      ],
      [
        "an empty snapshot_as_of",
        { query: "test", snapshot_as_of: "" },
        { query: "test", max_results: 10, max_tokens_per_page: 1024, snapshot_as_of: "" },
      ],
      [
        "empty date filters",
        { query: "test", search_after_date_filter: "", search_before_date_filter: "", last_updated_after_filter: "", last_updated_before_filter: "" },
        {
          query: "test",
          max_results: 10,
          max_tokens_per_page: 1024,
          search_after_date_filter: "",
          search_before_date_filter: "",
          last_updated_after_filter: "",
          last_updated_before_filter: "",
        },
      ],
      [
        "latitude and longitude",
        { query: "test", latitude: 37.7749, longitude: -122.4194 },
        { query: "test", max_results: 10, max_tokens_per_page: 1024, latitude: 37.7749, longitude: -122.4194 },
      ],
      [
        "zero coordinates",
        { query: "test", latitude: 0, longitude: 0 },
        { query: "test", max_results: 10, max_tokens_per_page: 1024, latitude: 0, longitude: 0 },
      ],
      [
        "snapshot_as_of and display_server_time",
        { query: ["a", "b", "c", "d", "e"], snapshot_as_of: "2026-11-01T00:00:00Z", display_server_time: true },
        { query: ["a", "b", "c", "d", "e"], max_results: 10, max_tokens_per_page: 1024, snapshot_as_of: "2026-11-01T00:00:00Z", display_server_time: true },
      ],
    ])("should forward %s to the search API request body", async (_label, args, expected) => {
      global.fetch = vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({ results: [], server_time: "0.090s" }),
      } as Response);

      const { client, server } = await connectInMemoryClient();
      try {
        const result: any = await client.callTool({ name: "perplexity_search", arguments: args });

        expect(result.isError).toBeFalsy();
        expect(result.content[0].text).toContain("Server time: 0.090s");
        const upstreamBody = JSON.parse(
          (global.fetch as ReturnType<typeof vi.fn>).mock.calls[0][1].body as string
        );
        expect(upstreamBody).toEqual(expected);
      } finally {
        await client.close();
        await server.close();
      }
    });

    it.each([
      ["max_results above 50", { query: "test", max_results: 51 }, "Number must be less than or equal to 50"],
      ["max_results below 1", { query: "test", max_results: 0 }, "Number must be greater than or equal to 1"],
      ["a fractional max_results", { query: "test", max_results: 2.5 }, "Expected integer, received float"],
      ["max_tokens_per_page above 1000000", { query: "test", max_tokens_per_page: 1_000_001 }, "Number must be less than or equal to 1000000"],
      ["max_tokens_per_page below 1", { query: "test", max_tokens_per_page: 0 }, "Number must be greater than or equal to 1"],
      ["a fractional max_tokens_per_page", { query: "test", max_tokens_per_page: 64.5 }, "Expected integer, received float"],
      ["latitude above 90", { query: "test", latitude: 91, longitude: 0 }, "Number must be less than or equal to 90"],
      ["an empty query array", { query: [] }, "Array must contain at least 1 element(s)"],
      ["more than 5 queries", { query: ["a", "b", "c", "d", "e", "f"] }, "Array must contain at most 5 element(s)"],
      ["more than 20 languages", { query: "test", search_language_filter: Array(21).fill("en") }, "Array must contain at most 20 element(s)"],
      ["a language code that is not 2 letters", { query: "test", search_language_filter: ["eng"] }, "String must contain exactly 2 character(s)"],
      ["an unknown search_type", { query: "test", search_type: "images" }, "Invalid enum value"],
    ])("should reject %s without calling the search API", async (_label, args, message) => {
      global.fetch = vi.fn();

      const { client, server } = await connectInMemoryClient();
      try {
        const result: any = await client.callTool({ name: "perplexity_search", arguments: args });

        expect(result.isError).toBe(true);
        expect(result.content[0].text).toContain(message);
        expect(global.fetch).not.toHaveBeenCalled();
      } finally {
        await client.close();
        await server.close();
      }
    });

    it("should forward markdown, highlights subqueries, and the Context API maximums", async () => {
      global.fetch = vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({
          request_id: "req_transport",
          results: [{ url: "https://example.com", status: { type: "ok", status_code: 200 } }],
        }),
      } as Response);

      const { client, server } = await connectInMemoryClient();
      try {
        const args = {
          urls: ["https://example.com"],
          formats: ["markdown", "highlights"],
          markdown: { inline_links: true },
          highlights: { query: "pricing", max_tokens_per_url: 32768, subqueries: ["a", "b", "c", "d"] },
          timeout_ms: 120000,
        };
        const result: any = await client.callTool({ name: "perplexity_context", arguments: args });

        expect(result.isError).toBeFalsy();
        const [, init] = (global.fetch as ReturnType<typeof vi.fn>).mock.calls[0];
        expect(JSON.parse(init.body as string)).toEqual(args);
      } finally {
        await client.close();
        await server.close();
      }
    });

    it.each([
      ["timeout_ms above 120000", { urls: ["https://example.com"], timeout_ms: 120001 }, "Number must be less than or equal to 120000"],
      ["highlights.max_tokens_per_url above 32768", { urls: ["https://example.com"], highlights: { query: "q", max_tokens_per_url: 32769 } }, "Number must be less than or equal to 32768"],
      ["more than 4 highlights.subqueries", { urls: ["https://example.com"], highlights: { query: "q", subqueries: ["a", "b", "c", "d", "e"] } }, "Array must contain at most 4 element(s)"],
      ["a markdown field the Context API does not have", { urls: ["https://example.com"], markdown: { foo: true } }, "Unrecognized key(s) in object: 'foo'"],
    ])("should reject %s without calling the Context API", async (_label, args, message) => {
      global.fetch = vi.fn();

      const { client, server } = await connectInMemoryClient();
      try {
        const result: any = await client.callTool({ name: "perplexity_context", arguments: args });

        expect(result.isError).toBe(true);
        expect(result.content[0].text).toContain(message);
        expect(global.fetch).not.toHaveBeenCalled();
      } finally {
        await client.close();
        await server.close();
      }
    });

    it("should emit progress notifications when the client requests progress", async () => {
      const events = [
        { type: "response.created", response: { id: "resp_progress" } },
        {
          type: "response.reasoning.search_queries",
          queries: ["progress test query"],
        },
        {
          type: "response.completed",
          response: {
            id: "resp_progress",
            status: "completed",
            output: [
              {
                type: "message",
                id: "msg_1",
                status: "completed",
                role: "assistant",
                content: [{ type: "output_text", text: "done", annotations: [] }],
              },
            ],
          },
        },
      ];
      const payload =
        events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join("") +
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

      const { client, server } = await connectInMemoryClient();
      try {
        const progressMessages: Array<string | undefined> = [];
        const result: any = await client.callTool(
          {
            name: "perplexity_research",
            arguments: { messages: [{ role: "user", content: "test" }] },
          },
          undefined,
          {
            onprogress: (p) => {
              progressMessages.push(p.message);
            },
          }
        );

        expect(result.isError).toBeFalsy();
        expect(progressMessages).toContain("Searching: progress test query");
      } finally {
        await client.close();
        await server.close();
      }
    });

    it("should route each tool to its documented effort level and request direct search only for research", async () => {
      const cases: Array<{ tool: string; effort: string }> = [
        { tool: "perplexity_ask", effort: ASK_PRESET },
        { tool: "perplexity_reason", effort: REASON_PRESET },
        { tool: "perplexity_research", effort: RESEARCH_PRESET },
      ];

      for (const { tool, effort } of cases) {
        global.fetch = vi.fn().mockResolvedValue(agentSseResponse("ok"));
        const { client, server } = await connectInMemoryClient();
        try {
          const result: any = await client.callTool({
            name: tool,
            arguments: { messages: [{ role: "user", content: "test" }] },
          });
          expect(result.isError).toBeFalsy();
          const upstreamBody = JSON.parse(
            (global.fetch as ReturnType<typeof vi.fn>).mock.calls[0][1].body as string
          );
          expect(upstreamBody.effort).toBe(effort);
          expect(upstreamBody).not.toHaveProperty("preset");
          expect(upstreamBody.tools).toEqual(
            tool === "perplexity_research" ? [{ type: "web_search" }] : undefined
          );
          expect(
            (global.fetch as ReturnType<typeof vi.fn>).mock.calls[0][0]
          ).toBe("https://api.perplexity.ai/v1/agent");
        } finally {
          await client.close();
          await server.close();
        }
      }
    });
  });

});
