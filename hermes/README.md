# Perplexity plugin for Hermes Agent

This plugin connects [Hermes Agent](https://github.com/NousResearch/hermes-agent) to Perplexity's hosted MCP server at `https://api.perplexity.ai/mcp`. It adds five tools:

- `perplexity_search`: ranked web results from the Search API
- `perplexity_context`: page content by URL from the Context API
- `perplexity_ask`: web-grounded answers with citations
- `perplexity_research`: in-depth research reports
- `perplexity_reason`: step-by-step reasoning over web results

## Install

Install the plugin from this directory, then enable it. Hermes installs portable plugins disabled until you enable them.

```bash
hermes plugins install perplexityai/modelcontextprotocol/hermes --no-enable
hermes plugins enable perplexity
```

Add your API key from the [API Console](https://console.perplexity.ai) to `~/.hermes/.env`:

```bash
PERPLEXITY_API_KEY=your_key_here
```

Hermes reads the key and sends it as a bearer token. If the key is not set, Hermes does not connect and names the missing variable in the server status.

## Why a separate directory

The root `mcp.json` starts the local stdio server and does not forward `PERPLEXITY_API_KEY`. Hermes gives stdio servers a filtered environment, so the local server would start without your key. This directory points Hermes at the hosted server and sends the key as a header.
