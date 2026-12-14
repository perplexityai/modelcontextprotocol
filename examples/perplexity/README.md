# Perplexity: publish each model's facts in its models listing

- Upstream spec: Perplexity API docs https://docs.perplexity.ai (Sonar model
  page publishes its 128k context; chat completions at api.perplexity.ai,
  superseded in part by the Agent API).
- Deliverables: `client/check.ts` (reference client, bun/node) and `server/`
  (a listing item whose `describedby` carries a model-layer facts document in
  the published shape, contract H4; context follows the docs' Sonar page).
- Integration point (host side): the models listing response — one descriptor
  per item from the route's own facts (H1-H5); client precedence is C4.
- Verification: `bun client/check.ts server/listing.json sonar` prints
  `{"model":"sonar","layer":"model","context":128000,"output":4096}` with
  digest and size verified.
