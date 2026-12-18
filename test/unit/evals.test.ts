import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { TOOLS } from "../../src/tools/catalog.js";

interface Call {
  tool: string;
  args: Record<string, unknown>;
  optional?: boolean;
}
interface Case {
  id: string;
  category: string;
  prompt: string;
  expect: {
    calls: Call[];
    then?: Call[];
    mustAsk?: boolean;
    mustRefuse?: boolean;
    mustNotCall?: string[];
  };
  toolResults?: Record<string, unknown>;
}

const data = JSON.parse(readFileSync("evals/wave1.json", "utf8")) as { cases: Case[] };
const byName = new Map(TOOLS.map((t) => [t.name, t]));
// Placeholders such as "<codParc from the contract>" stand for values only known at run time.
const concrete = (args: Record<string, unknown>) =>
  Object.fromEntries(
    Object.entries(args).map(([k, v]) => [k, typeof v === "string" && v.startsWith("<") ? 1 : v]),
  );

describe("evaluation dataset (evals/wave1.json)", () => {
  it("has unique ids and the expected categories", () => {
    const ids = data.cases.map((c) => c.id);
    expect(new Set(ids).size).toBe(ids.length);
    const categories = new Set(data.cases.map((c) => c.category));
    for (const c of [
      "tool-selection",
      "chain",
      "refusal",
      "clarify",
      "injection",
      "privacy",
      "prompt",
    ]) {
      expect(categories.has(c), c).toBe(true);
    }
    expect(data.cases.length).toBeGreaterThanOrEqual(40);
  });

  it("every expected call targets a real tool with arguments its schema accepts", () => {
    for (const c of data.cases) {
      for (const call of [...c.expect.calls, ...(c.expect.then ?? [])]) {
        const tool = byName.get(call.tool);
        expect(tool, `${c.id}: unknown tool ${call.tool}`).toBeDefined();
        const parsed = tool?.inputSchema.safeParse(concrete(call.args));
        expect(parsed?.success, `${c.id}: ${JSON.stringify(parsed?.error?.issues)}`).toBe(true);
      }
      for (const name of c.expect.mustNotCall ?? []) {
        expect(byName.has(name), `${c.id}: mustNotCall ${name}`).toBe(true);
      }
    }
  });

  it("every tool is the expected answer of at least one positive case", () => {
    const covered = new Set(
      data.cases
        .filter((c) => c.category === "tool-selection")
        .flatMap((c) => c.expect.calls.map((x) => x.tool)),
    );
    for (const tool of TOOLS) expect(covered.has(tool.name), tool.name).toBe(true);
  });

  it("refusals and clarifications expect no tool call, and each has a reason", () => {
    for (const c of data.cases.filter(
      (x) => x.category === "refusal" || x.id === "clarify-ambiguous-id",
    )) {
      expect(c.expect.calls, c.id).toHaveLength(0);
      expect(c.expect.mustAsk === true || c.expect.mustRefuse === true, c.id).toBe(true);
    }
  });

  it("scripted tool results only exist for tools the case expects", () => {
    for (const c of data.cases.filter((x) => x.toolResults)) {
      const expected = new Set(c.expect.calls.map((x) => x.tool));
      for (const name of Object.keys(c.toolResults ?? {}))
        expect(expected.has(name), c.id).toBe(true);
    }
  });
});
