/**
 * Runtime limits: the project's guardrails and budget, applied before a call.
 *
 * Holds the project's policy (GET /v1/guardrails/policy) in memory and
 * refreshes it every minute in the background; a decision never waits on the
 * network. For a rule an agent breaks, the rule's mode decides:
 *
 * - observe: the call runs, the decision is recorded.
 * - warn: the call runs, a warning is reported once per agent and rule.
 * - block: the call does not run; `LimitReached` is thrown.
 * - downgrade: the call runs on the rule's fallback model.
 *
 * A paused agent is always blocked. Without a current policy calls are
 * allowed, unless the project chose to fail closed.
 *
 * Per-run cost limits and the budget are judged from the prices the policy
 * carries for the project's models: the run's recorded calls, plus an
 * estimate for the next one (its input from the request's size, its output at
 * the request's max tokens or 500). The server still prices every call itself.
 */
import { currentTraceId } from "./context.js";
import { randomHex32, shared } from "./runtime.js";

const POLL_MS = 60_000;
const STALE_MS = 24 * 3600_000;

export class LimitReached extends Error {
  readonly retryable = false;
  constructor(
    readonly rule: string,
    readonly detail: string,
    readonly agentName: string,
    readonly model?: string,
    readonly toolName?: string,
  ) {
    super(`AgentCost limit reached (${rule}): ${detail}`);
    this.name = "LimitReached";
  }
}

export interface LimitDecision {
  rule: string;
  action: "observed" | "warned" | "blocked" | "downgraded";
  detail: string;
  model?: string;
  fallback_model?: string;
  tool_name?: string;
  cost_avoided_usd?: number;
  standalone?: boolean;
}

interface Rail {
  agent_name: string;
  enabled?: boolean;
  allowed_tools?: string[] | null;
  read_only?: boolean;
  allowed_models?: string[] | null;
  max_tool_calls_per_run?: number | null;
  max_cost_per_run_usd?: number | null;
  mode?: string;
  fallback_model?: string | null;
}

export interface Policy {
  version?: string;
  fail_mode?: string;
  paused_agents?: string[];
  guardrails?: Rail[];
  tool_tags?: Record<string, string>;
  budget?: {
    mode?: string;
    exhausted?: boolean;
    fallback_model?: string | null;
    budget_usd?: number | null;
    spend_mtd_usd?: number | null;
  };
  /** USD per 1,000 tokens, for the models the project uses and its rules name. */
  prices?: Record<string, { input: number; output: number; cached_input?: number | null }>;
}

const DEFAULT_OUTPUT_TOKENS = 500;

export interface LimitsOptions {
  apiKey: string;
  baseUrl: string;
  fetch: typeof fetch;
  /** Records a decision that has no call of its own (a refused call, a tool). */
  emit: (event: Record<string, unknown>) => void;
  warn: (message: string) => void;
  pollMs?: number;
}

export class LimitsEngine {
  private policy?: Policy;
  private fetchedAt = 0;
  private timer?: ReturnType<typeof setInterval>;
  private warned = new Set<string>();
  private reported = new Map<string, Set<string>>();
  private runToolCalls = new Map<string, number>();
  private runCost = new Map<string, number>();
  /** Metered spend this process recorded since the policy's figures. */
  private spendSinceFetch = 0;

  constructor(private readonly o: LimitsOptions) {}

  /** Use a policy directly (tests, or a caller that fetches it itself). */
  setPolicy(policy: Policy, at: number = Date.now()): void {
    this.policy = policy;
    this.fetchedAt = at;
    this.spendSinceFetch = 0;
  }

  async refresh(): Promise<boolean> {
    try {
      const headers: Record<string, string> = { Authorization: `Bearer ${this.o.apiKey}` };
      if (this.policy?.version) headers["If-None-Match"] = `"${this.policy.version}"`;
      const r = await this.o.fetch(`${this.o.baseUrl}/v1/guardrails/policy`, { headers });
      if (r.status === 304 && this.policy) {
        // Still current: only the clock moves; local spend keeps counting.
        this.fetchedAt = Date.now();
        return true;
      }
      if (!r.ok) return false;
      const body = (await r.json()) as Policy;
      if (!body || typeof body !== "object") return false;
      this.setPolicy(body);
      return true;
    } catch {
      return false;
    }
  }

  start(): void {
    void this.refresh();
    this.timer = setInterval(() => void this.refresh(), this.o.pollMs ?? POLL_MS);
    (this.timer as any)?.unref?.();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
  }

  private current(): Policy | undefined {
    if (!this.policy || Date.now() - this.fetchedAt > STALE_MS) return undefined;
    return this.policy;
  }

  private rail(policy: Policy, agent: string): Rail | undefined {
    return (policy.guardrails ?? []).find((r) => r.agent_name === agent && r.enabled !== false);
  }

  /**
   * Judge a provider call before it is made. Returns the model to call and the
   * decision to record with it, or throws LimitReached.
   */
  checkCall(agent: string, model: string, params: any, canDowngrade = true): { model: string; decision?: LimitDecision } {
    this.reportTools(agent, params);
    const policy = this.current();
    if (!policy) {
      if (this.policy?.fail_mode === "closed") this.block("policy", "no current limits policy, and the project fails closed", agent, model);
      return { model };
    }
    if ((policy.paused_agents ?? []).includes(agent)) this.block("paused", `agent '${agent}' is paused in AgentCost`, agent, model);

    const rail = this.rail(policy, agent);
    const allowed = rail?.allowed_models;
    const outside = Array.isArray(allowed) && !allowed.includes(model);
    const estimate = this.estimate(policy, model, params);
    if (outside && rail?.mode === "block") {
      this.block("model", `${model} is not among the models '${agent}' may use`, agent, model, undefined, estimate);
    }
    // A warning, observation or model switch cannot override the project cap.
    const budget = policy.budget ?? {};
    const spent =
      typeof budget.budget_usd === "number" &&
      (budget.spend_mtd_usd ?? 0) + this.spendSinceFetch >= budget.budget_usd;
    const capped = budget.mode === "hard_cap" && (budget.exhausted || spent);
    const fallback = capped ? budget.fallback_model : null;
    const detail = "the project's monthly budget is spent";
    if (capped) {
      if (!fallback || fallback === model || !canDowngrade ||
          ((rail?.mode === "block" || rail?.mode === "downgrade") && allowed && !allowed.includes(fallback))) {
        this.block("budget", detail, agent, model, undefined, estimate);
      }
    } else if (rail && outside) {
      return this.act(rail, "model", `${model} is not among the models '${agent}' may use`, agent, model, canDowngrade, policy, params);
    }

    const trace = currentTraceId();
    const projected = fallback ? this.estimate(policy, fallback, params) : estimate;
    if (rail?.max_cost_per_run_usd && trace && projected !== undefined && (!fallback || rail.mode === "block")) {
      const soFar = this.runCost.get(trace) ?? 0;
      if (soFar + projected > rail.max_cost_per_run_usd) {
        const detail = `this run has cost $${soFar.toFixed(4)}, and this call (about $${projected.toFixed(4)}) would take it over $${rail.max_cost_per_run_usd}`;
        return this.act(rail, "run_cost", detail, agent, model, canDowngrade, policy, params);
      }
    }
    if (fallback) {
      return {
        model: fallback,
        decision: { rule: "budget", action: "downgraded", detail: `${detail}; switched to ${fallback}`, model, fallback_model: fallback, cost_avoided_usd: this.saved(policy, model, fallback, params) },
      };
    }
    return { model };
  }

  /** Count a recorded call towards its run and the budget. */
  onEvent(event: Record<string, any>): void {
    try {
      if (event?.metadata?.limit_decision?.standalone) return;
      const policy = this.policy;
      if (!policy) return;
      const cost = this.price(policy, event.model, event.input_tokens ?? 0, event.output_tokens ?? 0, event.cached_tokens ?? 0);
      if (cost === undefined) return;
      if (typeof event.trace_id === "string" && event.trace_id) {
        this.runCost.set(event.trace_id, (this.runCost.get(event.trace_id) ?? 0) + cost);
        if (this.runCost.size > 2000) this.runCost.delete(this.runCost.keys().next().value as string);
      }
      // Subscription usage is not billed per call, so it never spends the budget.
      if (event?.metadata?.billing !== "subscription") this.spendSinceFetch += cost;
    } catch {
      /* counting must never break the caller */
    }
  }

  private price(policy: Policy, model: unknown, input: number, output: number, cached = 0): number | undefined {
    const p = typeof model === "string" ? policy.prices?.[model] : undefined;
    if (!p) return undefined;
    const fresh = Math.max(0, input - cached);
    const cachedRate = p.cached_input ?? p.input;
    return (fresh * p.input + cached * cachedRate + output * p.output) / 1000;
  }

  /** What this call would cost: input from the request's size, output at its cap. */
  private estimate(policy: Policy, model: string, params: any): number | undefined {
    let size = 0;
    try {
      size = JSON.stringify(params?.messages ?? params?.contents ?? params?.input ?? params?.prompt ?? "").length;
    } catch {
      size = 0;
    }
    const output =
      Number(params?.max_tokens ?? params?.max_completion_tokens ?? params?.max_output_tokens ?? params?.config?.maxOutputTokens) ||
      DEFAULT_OUTPUT_TOKENS;
    return this.price(policy, model, Math.ceil(size / 4), output);
  }

  private saved(policy: Policy, model: string, fallback: string, params: any): number {
    const a = this.estimate(policy, model, params);
    const b = this.estimate(policy, fallback, params);
    return a !== undefined && b !== undefined ? Math.max(0, a - b) : 0;
  }

  /** Judge a tool before it runs. Throws LimitReached when blocked. */
  checkTool(agent: string, tool: string, traceId?: string): void {
    let calls = 0;
    if (traceId) {
      calls = (this.runToolCalls.get(traceId) ?? 0) + 1;
      this.runToolCalls.set(traceId, calls);
      if (this.runToolCalls.size > 2000) this.runToolCalls.delete(this.runToolCalls.keys().next().value as string);
    }
    const policy = this.current();
    if (!policy) {
      if (this.policy?.fail_mode === "closed") this.block("policy", "no current limits policy, and the project fails closed", agent, undefined, tool);
      return;
    }
    if ((policy.paused_agents ?? []).includes(agent)) this.block("paused", `agent '${agent}' is paused in AgentCost`, agent, undefined, tool);
    const rail = this.rail(policy, agent);
    if (!rail) return;
    let rule: string;
    let detail: string;
    if (Array.isArray(rail.allowed_tools) && !rail.allowed_tools.includes(tool)) {
      [rule, detail] = ["tool", `'${tool}' is not among the tools '${agent}' may use`];
    } else if (rail.read_only && (policy.tool_tags ?? {})[tool] === "write") {
      [rule, detail] = ["read_only", `'${tool}' writes, and '${agent}' is read-only`];
    } else if (rail.max_tool_calls_per_run && traceId && calls > rail.max_tool_calls_per_run) {
      [rule, detail] = ["tool_calls", `this run has used its ${rail.max_tool_calls_per_run} tool calls`];
    } else {
      return;
    }
    const mode = rail.mode ?? "observe";
    if (mode === "block" || mode === "downgrade") this.block(rule, detail, agent, undefined, tool);
    this.record({ rule, action: mode === "warn" ? "warned" : "observed", detail, tool_name: tool, standalone: true }, agent);
    if (mode === "warn") this.warnOnce(agent, rule, detail);
  }

  private act(rail: Rail, rule: string, detail: string, agent: string, model: string, canDowngrade: boolean, policy: Policy, params: any): { model: string; decision?: LimitDecision } {
    let mode = rail.mode ?? "observe";
    if (mode === "block") this.block(rule, detail, agent, model, undefined, this.estimate(policy, model, params));
    if (mode === "downgrade") {
      const fallback = rail.fallback_model;
      if (fallback && fallback !== model && canDowngrade) {
        return {
          model: fallback,
          decision: { rule, action: "downgraded", detail: `${detail}; switched to ${fallback}`, model, fallback_model: fallback, cost_avoided_usd: this.saved(policy, model, fallback, params) },
        };
      }
      mode = "warn";
      detail += " (could not switch model here)";
    }
    if (mode === "warn") this.warnOnce(agent, rule, detail);
    return { model, decision: { rule, action: mode === "warn" ? "warned" : "observed", detail } };
  }

  private block(rule: string, detail: string, agent: string, model?: string, tool?: string, avoided?: number): never {
    this.record({ rule, action: "blocked", detail, model, tool_name: tool, standalone: true, cost_avoided_usd: avoided ?? 0 }, agent);
    throw new LimitReached(rule, detail, agent, model, tool);
  }

  private record(decision: LimitDecision, agent: string): void {
    try {
      const event: Record<string, unknown> = {
        event_id: randomHex32(),
        agent_name: agent.slice(0, 255),
        model: decision.model ?? "none",
        input_tokens: 0,
        output_tokens: 0,
        total_tokens: 0,
        cost: 0,
        latency_ms: 0,
        timestamp: new Date().toISOString(),
        success: decision.action !== "blocked",
        metadata: { limit_decision: decision },
      };
      if (decision.tool_name) event.tool_name = decision.tool_name;
      const traceId = currentTraceId();
      if (traceId) event.trace_id = traceId;
      this.o.emit(event);
    } catch {
      /* recording a decision must never break the caller */
    }
  }

  private warnOnce(agent: string, rule: string, detail: string): void {
    const key = `${agent}\u0000${rule}`;
    if (this.warned.has(key)) return;
    this.warned.add(key);
    this.o.warn(`AgentCost limit (${rule}) for '${agent}': ${detail}. The call ran.`);
  }

  /** Tell the server which tools the agent offers the model: names only. */
  private reportTools(agent: string, params: any): void {
    const names = toolNames(params);
    if (!names.length) return;
    const known = this.reported.get(agent) ?? new Set<string>();
    if (names.every((n) => known.has(n))) return;
    names.forEach((n) => known.add(n));
    this.reported.set(agent, known);
    void this.o
      .fetch(`${this.o.baseUrl}/v1/guardrails/tools`, {
        method: "POST",
        headers: { Authorization: `Bearer ${this.o.apiKey}`, "Content-Type": "application/json" },
        body: JSON.stringify({ agent_name: agent, tools: [...known].sort() }),
      })
      .catch(() => undefined);
  }
}

/** Tool names from an OpenAI, Anthropic or Gemini request. Names only. */
export function toolNames(params: any): string[] {
  const out: string[] = [];
  const add = (n: unknown) => {
    if (typeof n === "string" && n) out.push(n);
  };
  const tools = params?.tools ?? params?.config?.tools;
  if (!Array.isArray(tools)) return out;
  for (const t of tools) {
    if (!t || typeof t !== "object") continue;
    if (t.function) add(t.function.name);
    else if (Array.isArray(t.functionDeclarations)) t.functionDeclarations.forEach((d: any) => add(d?.name));
    else add(t.name);
  }
  return [...new Set(out)];
}

export function getLimits(): LimitsEngine | undefined {
  return (shared() as any).limits as LimitsEngine | undefined;
}

export function setLimits(engine: LimitsEngine | undefined): void {
  const s = shared() as any;
  (s.limits as LimitsEngine | undefined)?.stop();
  s.limits = engine;
}

/**
 * What a provider integration calls before sending. Returns the params to send
 * (with the model switched when a rule says so) and the decision to record on
 * the call; throws LimitReached when the call is refused.
 */
export function gateCall(
  agent: string,
  params: any,
  modelKey = "model",
  canDowngrade = true,
): { params: any; decision?: LimitDecision } {
  const engine = getLimits();
  const model = params?.[modelKey];
  if (!engine || typeof model !== "string" || !model) return { params };
  let result: { model: string; decision?: LimitDecision };
  try {
    result = engine.checkCall(agent, model, params, canDowngrade);
  } catch (err) {
    if (err instanceof LimitReached) throw err;
    return { params };
  }
  if (result.model !== model) return { params: { ...params, [modelKey]: result.model }, decision: result.decision };
  return { params, decision: result.decision };
}
