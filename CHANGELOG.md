# Changelog

All notable changes to the AgentCost TypeScript / JavaScript SDK.
Format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/).

## [0.2.2] - 2026-12-26

### Fixed
- A project's hard budget cap now always applies. A guardrail set to observe,
  warn or switch models could let a call through after the monthly budget was
  spent. Once the cap is reached, only the budget's fallback model can let
  calls continue.
- The cost-per-run check uses the fallback model's price when a call is
  switched to it.

## [0.2.1] - 2026-12-04

### Changed
- README and the gateway example use `gpt-5.5`. The examples used `gpt-4o`,
  which OpenAI retires on January 14, 2027.

## [0.2.0] - 2026-11-30

### Added
- **Runtime limits.** The project's guardrails and budget are applied before
  each call from a policy held in memory and refreshed every minute. Each
  guardrail's mode decides what a breaking call does: `observe`, `warn`,
  `block` (rejects with `LimitReached` before anything is sent) or `downgrade`
  (sent to the guardrail's fallback model). Applies to OpenAI, Anthropic and
  Google Gen AI clients. The Vercel AI SDK middleware can stop a call but not
  switch it (a switch becomes a warning). LangChain.js calls through
  `agentcostCallbacks()` can be stopped the same way; LangChain logs the
  refusal once before rethrowing it.
- Checked before each call: a paused agent (always refused), the allowed
  models, the budget hard cap (refused, or switched to the budget's fallback
  model) and the cost per run. Both money checks use prices the policy carries
  for the project's models: the run's recorded calls and this process's spend,
  plus an estimate for the next call. `tool()` checks allowed tools, read-only
  and tool calls per run before the tool runs.
- The policy is fetched with `If-None-Match`; an unchanged policy costs a 304.
- Decisions travel in the event as `metadata.limit_decision`; tool names a
  request offers the model are reported once per new set, names only.
- `init({ limits: false })` turns it off; it is off in `localMode`. Existing
  guardrails start in `observe`.

## [0.1.2] - 2026-11-20

### Changed
- README: removed a stale "not published yet" note. No code changes.

## [0.1.1] - 2026-11-20

### Changed
- Documentation and examples: the gateway guide and examples are vendor-neutral
  (`docs/gateways.md`, `examples/gateway.ts`). No code changes.

## [0.1.0] - 2026-11-20

### Added
- Integrations: OpenAI (incl. Azure and OpenAI-compatible gateways), Anthropic,
  Google Gen AI, LangChain.js callback handler, Vercel AI SDK language and
  embedding middleware.
- Attribution context: `agent()`, `metadata()`, `workflow()`, `step()`,
  `tool()`, `outcome()`, shared across async boundaries with AsyncLocalStorage.
- Event fields matching the Python SDK: idempotency `event_id`,
  `metadata.usage_source` (`response` / `estimated` / `missing`),
  `response_model`, `response_id`, `gateway_host`, `stream_options_rejected`,
  `_ac_caps` capability fingerprint, cache read and cache write tokens.
- Batched delivery with retry of the same batch (stable `event_id`s) on network
  errors, timeouts, 408, 429 and 5xx.
- ESM and CommonJS builds with types; one shared tracker when both are loaded.
