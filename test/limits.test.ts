import { test, describe, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import * as ac from "../src/index.js";
import { LimitsEngine, setLimits, toolNames, type Policy } from "../src/limits.js";
import { getTracker } from "../src/tracker.js";
import { Endpoint, MODEL, chatCompletion, json } from "./helpers.js";

const MSG = [{ role: "user" as const, content: "hi" }];
const CHEAP = "gpt-5.4-nano";

function rail(over: Record<string, unknown> = {}) {
  return { agent_name: "worker", enabled: true, allowed_tools: null, read_only: false, allowed_models: null, mode: "observe", fallback_model: null, ...over };
}

function install(policy: Policy, fetchImpl: any = async () => json(200, {})): { warnings: string[]; posts: any[] } {
  const warnings: string[] = [];
  const posts: any[] = [];
  const engine = new LimitsEngine({
    apiKey: "sk_test",
    baseUrl: "http://limits.invalid",
    fetch: (async (url: string, init?: any) => {
      if (init?.method === "POST") posts.push(JSON.parse(String(init.body)));
      return fetchImpl(url, init);
    }) as any,
    emit: (e) => (getTracker() as any).record(e),
    warn: (m) => warnings.push(m),
  });
  engine.setPolicy(policy);
  setLimits(engine);
  return { warnings, posts };
}

function events() {
  return ac.getLocalEvents().filter((e) => (e as any).record_type !== "outcome") as any[];
}

describe("runtime limits", () => {
  beforeEach(() => ac.init({ localMode: true, defaultAgentName: "worker" }));
  afterEach(async () => {
    setLimits(undefined);
    await ac.shutdown();
  });

  test("observe: the call runs and carries the decision", async () => {
    install({ guardrails: [rail({ allowed_models: ["o3"] })] });
    const ep = new Endpoint().push(() => json(200, chatCompletion()));
    await ac.instrumentOpenAI(ep.client()).chat.completions.create({ model: MODEL, messages: MSG });
    assert.equal(ep.requests.length, 1);
    const [e] = events();
    assert.equal(e.metadata.limit_decision.action, "observed");
    assert.equal(e.metadata.limit_decision.rule, "model");
  });

  test("block: refused before anything is sent, recorded as a standalone decision", async () => {
    install({ guardrails: [rail({ allowed_models: ["o3"], mode: "block" })] });
    const ep = new Endpoint();
    await assert.rejects(
      ac.instrumentOpenAI(ep.client()).chat.completions.create({ model: MODEL, messages: MSG }),
      (err: any) => err instanceof ac.LimitReached && err.rule === "model" && err.retryable === false,
    );
    assert.equal(ep.requests.length, 0);
    const [e] = events();
    assert.equal(e.metadata.limit_decision.action, "blocked");
    assert.equal(e.metadata.limit_decision.standalone, true);
  });

  test("downgrade: the fallback model is what gets sent", async () => {
    install({ guardrails: [rail({ allowed_models: [CHEAP], mode: "downgrade", fallback_model: CHEAP })] });
    const ep = new Endpoint().push(() => json(200, chatCompletion()));
    await ac.instrumentOpenAI(ep.client()).chat.completions.create({ model: MODEL, messages: MSG });
    assert.equal(ep.requests[0].body.model, CHEAP);
    const [e] = events();
    assert.equal(e.model, CHEAP);
    assert.equal(e.metadata.limit_decision.action, "downgraded");
    assert.equal(e.metadata.limit_decision.model, MODEL);
  });

  test("a paused agent is refused whatever its rule", async () => {
    install({ paused_agents: ["worker"], guardrails: [rail()] });
    const ep = new Endpoint();
    await assert.rejects(
      ac.instrumentOpenAI(ep.client()).chat.completions.create({ model: MODEL, messages: MSG }),
      (err: any) => err.rule === "paused",
    );
    assert.equal(ep.requests.length, 0);
  });

  test("a spent budget switches to its fallback, or refuses without one", async () => {
    install({ budget: { mode: "hard_cap", exhausted: true, fallback_model: CHEAP } });
    const ep = new Endpoint().push(() => json(200, chatCompletion()));
    await ac.instrumentOpenAI(ep.client()).chat.completions.create({ model: MODEL, messages: MSG });
    assert.equal(ep.requests[0].body.model, CHEAP);

    install({ budget: { mode: "hard_cap", exhausted: true } });
    await assert.rejects(
      ac.instrumentOpenAI(new Endpoint().client()).chat.completions.create({ model: MODEL, messages: MSG }),
      (err: any) => err.rule === "budget",
    );
  });

  for (const mode of ["observe", "warn", "downgrade"]) {
    test(`${mode} cannot override an exhausted project budget`, async () => {
      const { warnings } = install({
        guardrails: [rail({ mode, allowed_models: [CHEAP], fallback_model: CHEAP })],
        budget: { mode: "hard_cap", exhausted: true },
      });
      const ep = new Endpoint();
      await assert.rejects(
        ac.instrumentOpenAI(ep.client()).chat.completions.create({ model: MODEL, messages: MSG }),
        (err: any) => err instanceof ac.LimitReached && err.rule === "budget",
      );
      assert.equal(ep.requests.length, 0);
      assert.deepEqual(warnings, []);
      assert.deepEqual(events().map(e => e.metadata.limit_decision.action), ["blocked"]);
    });
  }

  test("budget fallback obeys the agent's model and run limits", async () => {
    const budget = { mode: "hard_cap", exhausted: true, fallback_model: CHEAP };
    const ep = new Endpoint();
    const call = () => ac.instrumentOpenAI(ep.client()).chat.completions.create({ model: MODEL, messages: MSG });
    install({ budget, guardrails: [rail({ mode: "block", allowed_models: [MODEL] })] });
    await assert.rejects(call(), (err: any) => err.rule === "budget");
    install({ budget, prices: { [CHEAP]: { input: 1, output: 1 } },
      guardrails: [rail({ mode: "block", max_cost_per_run_usd: 0.01 })] });
    await ac.workflow("job", async () => {
      await assert.rejects(call(), (err: any) => err.rule === "run_cost");
    });
    assert.equal(ep.requests.length, 0);
  });

  test("tool(): refused before the tool runs; allowed tools run", () => {
    install({ guardrails: [rail({ allowed_tools: ["web_search"], mode: "block" })] });
    let ran = 0;
    assert.throws(() => ac.tool("send_email", () => ran++), (err: any) => err.rule === "tool");
    ac.tool("web_search", () => ran++);
    assert.equal(ran, 1);
  });

  test("tool(): read-only in observe mode only records", () => {
    install({ guardrails: [rail({ read_only: true })], tool_tags: { send_email: "write" } });
    ac.tool("send_email", () => undefined);
    const [e] = events();
    assert.equal(e.metadata.limit_decision.rule, "read_only");
    assert.equal(e.metadata.limit_decision.action, "observed");
  });

  test("tool(): the per-run limit counts tool calls in the workflow", () => {
    install({ guardrails: [rail({ max_tool_calls_per_run: 1, mode: "block" })] });
    ac.workflow("triage", () => {
      ac.tool("a", () => undefined);
      assert.throws(() => ac.tool("b", () => undefined), (err: any) => err.rule === "tool_calls");
    });
  });

  test("tools offered to the model are reported once, names only", async () => {
    const { posts } = install({});
    const tools = [{ type: "function", function: { name: "web_search", parameters: { secret: "x" } } }];
    const ep = new Endpoint().push(() => json(200, chatCompletion()), () => json(200, chatCompletion()));
    const c = ac.instrumentOpenAI(ep.client());
    await c.chat.completions.create({ model: MODEL, messages: MSG, tools } as any);
    await c.chat.completions.create({ model: MODEL, messages: MSG, tools } as any);
    await new Promise((r) => setTimeout(r, 10));
    assert.deepEqual(posts, [{ agent_name: "worker", tools: ["web_search"] }]);
  });

  test("tool names come from OpenAI, Anthropic and Gemini shapes", () => {
    assert.deepEqual(toolNames({ tools: [{ function: { name: "a" } }, { name: "b" }] }), ["a", "b"]);
    assert.deepEqual(toolNames({ config: { tools: [{ functionDeclarations: [{ name: "c" }] }] } }), ["c"]);
  });

  test("no current policy: allowed, unless the project fails closed", async () => {
    const ep = new Endpoint().push(() => json(200, chatCompletion()));
    const engine = new LimitsEngine({ apiKey: "k", baseUrl: "x", fetch: (async () => json(500, {})) as any, emit: () => undefined, warn: () => undefined });
    setLimits(engine);
    await ac.instrumentOpenAI(ep.client()).chat.completions.create({ model: MODEL, messages: MSG });
    assert.equal(ep.requests.length, 1);

    engine.setPolicy({ fail_mode: "closed" }, Date.now() - 25 * 3600_000);
    await assert.rejects(
      ac.instrumentOpenAI(new Endpoint().client()).chat.completions.create({ model: MODEL, messages: MSG }),
      (err: any) => err.rule === "policy",
    );
  });
});

describe("runtime limits: cost, refresh, LangChain", () => {
  beforeEach(() => ac.init({ localMode: true, defaultAgentName: "worker" }));
  afterEach(async () => {
    setLimits(undefined);
    await ac.shutdown();
  });

  // $1 per 1K input and output tokens: chatCompletion() reports 12 in, 3 out.
  const prices = { [MODEL]: { input: 1, output: 1 }, [CHEAP]: { input: 0.001, output: 0.001 } };

  test("cost per run: the run's recorded calls plus this one's estimate", async () => {
    install({ prices, guardrails: [rail({ max_cost_per_run_usd: 0.05, mode: "block" })] });
    const ep = new Endpoint().push(() => json(200, chatCompletion()));
    const client = ac.instrumentOpenAI(ep.client());
    await ac.workflow("job", async () => {
      // 15 tokens recorded: $0.015. The next asks for up to 40 more: $0.055.
      await client.chat.completions.create({ model: MODEL, messages: MSG, max_tokens: 10 });
      await assert.rejects(
        client.chat.completions.create({ model: MODEL, messages: MSG, max_tokens: 40 }),
        (err: any) => err instanceof ac.LimitReached && err.rule === "run_cost",
      );
    });
    assert.equal(ep.requests.length, 1);
    const refused = events().find((e) => e.metadata.limit_decision?.action === "blocked");
    assert.ok(refused.metadata.limit_decision.cost_avoided_usd > 0);
    // A new run starts from nothing.
    ep.push(() => json(200, chatCompletion()));
    await ac.workflow("job", () => client.chat.completions.create({ model: MODEL, messages: MSG, max_tokens: 10 }));
    assert.equal(ep.requests.length, 2);
  });

  test("budget: this process's spend counts before the server sees it", async () => {
    install({ prices, budget: { mode: "hard_cap", exhausted: false, budget_usd: 0.02, spend_mtd_usd: 0.01, fallback_model: CHEAP } });
    const ep = new Endpoint().push(() => json(200, chatCompletion())).push(() => json(200, chatCompletion()));
    const client = ac.instrumentOpenAI(ep.client());
    await client.chat.completions.create({ model: MODEL, messages: MSG }); // +$0.015
    await client.chat.completions.create({ model: MODEL, messages: MSG });
    assert.deepEqual(ep.requests.map((r: any) => r.body.model), [MODEL, CHEAP]);
  });

  test("refresh: sends the version and keeps the policy on 304", async () => {
    const seen: any[] = [];
    const answers = [json(200, { version: "v1", paused_agents: ["worker"] }), new Response(null, { status: 304 })];
    const engine = new LimitsEngine({
      apiKey: "sk", baseUrl: "http://limits.invalid",
      fetch: (async (_u: string, init: any) => { seen.push(init?.headers ?? {}); return answers.shift(); }) as any,
      emit: () => undefined, warn: () => undefined,
    });
    assert.equal(await engine.refresh(), true);
    assert.equal(await engine.refresh(), true);
    assert.equal(seen[1]["If-None-Match"], '"v1"');
    assert.throws(() => engine.checkCall("worker", MODEL, {}), (err: any) => err.rule === "paused");
  });

  test("LangChain: a refused call never reaches the model", async () => {
    install({ guardrails: [rail({ allowed_models: [CHEAP], mode: "block" })] });
    const { ChatOpenAI } = await import("@langchain/openai");
    const ep = new Endpoint();
    const model = new ChatOpenAI({
      model: MODEL, apiKey: "sk-test", maxRetries: 0,
      configuration: { baseURL: "http://lc.invalid/v1", fetch: ep.fetch as any },
      callbacks: [ac.agentcostCallbacks()],
    });
    await assert.rejects(model.invoke("hi"), (err: any) => err instanceof ac.LimitReached && err.rule === "model");
    assert.equal(ep.requests.length, 0);
  });

  test("LangChain: a switch becomes a warning, and the call runs", async () => {
    const { warnings } = install({ guardrails: [rail({ allowed_models: [CHEAP], mode: "downgrade", fallback_model: CHEAP })] });
    const { ChatOpenAI } = await import("@langchain/openai");
    const ep = new Endpoint().push(() => json(200, chatCompletion()));
    const model = new ChatOpenAI({
      model: MODEL, apiKey: "sk-test", maxRetries: 0,
      configuration: { baseURL: "http://lc.invalid/v1", fetch: ep.fetch as any },
      callbacks: [ac.agentcostCallbacks()],
    });
    await model.invoke("hi");
    assert.equal(ep.requests.length, 1);
    assert.equal(warnings.length, 1);
    assert.equal(events()[0].metadata.limit_decision.action, "warned");
  });
});
