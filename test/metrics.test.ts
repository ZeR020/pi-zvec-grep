import assert from "node:assert/strict";
import test from "node:test";
import { estimateTokensFromChars, summarize, type Sample } from "../bench/compare.ts";

function sample(overrides: Partial<Sample>): Sample {
  return {
    task: "exact",
    arm: "baseline",
    trial: 1,
    correct: true,
    calls: 1,
    failedCalls: 0,
    startupMs: 0,
    indexBuildMs: 0,
    queryMs: 10,
    idlePromptChars: 0,
    idleSchemaChars: 0,
    resultChars: 0,
    cpuUserMs: 1,
    cpuSystemMs: 0,
    rssBytes: 1024,
    diskBytes: 0,
    ...overrides,
  };
}

test("summarize keeps cold index build separate from query time", () => {
  const summary = summarize([
    sample({ task: "exact", arm: "baseline", trial: 1, startupMs: 10, queryMs: 100 }),
    sample({ task: "exact", arm: "pi-zg", trial: 1, startupMs: 12, indexBuildMs: 700, queryMs: 25 }),
  ]);
  const exact = summary.tasks.find((task) => task.task === "exact");
  assert.ok(exact);
  const baseline = exact.arms.baseline;
  const zg = exact.arms["pi-zg"];
  assert.ok(baseline);
  assert.ok(zg);
  assert.equal(zg.indexBuildMs.p50, 700);
  assert.equal(zg.queryMs.p50, 25);
  assert.equal(zg.totalMs.p50, 737);
  assert.equal(baseline.indexBuildMs.p50, 0);
  assert.equal(baseline.queryMs.p50, 100);
  assert.equal(baseline.totalMs.p50, 110);
  assert.ok(exact.pairedDelta);
  assert.equal(exact.pairedDelta.queryMs.p50, -75);
  assert.equal(exact.pairedDelta.totalMs.p50, 627);
});

test("summarize reports missing trials without fabricating pairs", () => {
  const summary = summarize([
    sample({ task: "exact", arm: "baseline", trial: 1 }),
    sample({ task: "exact", arm: "baseline", trial: 2 }),
    sample({ task: "exact", arm: "baseline", trial: 3 }),
    sample({ task: "exact", arm: "pi-zg", trial: 1 }),
    sample({ task: "graph", arm: "baseline", trial: 1 }),
  ]);
  assert.deepEqual(summary.missing, [
    { task: "exact", arm: "pi-zg", trials: [2, 3] },
    { task: "graph", arm: "pi-zg", trials: [1] },
  ]);
  const exact = summary.tasks.find((task) => task.task === "exact");
  assert.ok(exact);
  assert.deepEqual(exact.pairedTrials, [1]);
  assert.deepEqual(exact.missing, [{ arm: "pi-zg", trials: [2, 3] }]);
  assert.ok(exact.arms["pi-zg"]);
  assert.equal(exact.arms["pi-zg"]?.trials, 1);
  const graph = summary.tasks.find((task) => task.task === "graph");
  assert.ok(graph);
  assert.deepEqual(graph.pairedTrials, []);
  assert.equal(graph.arms["pi-zg"], undefined);
  assert.equal(graph.pairedDelta, undefined);
  assert.deepEqual(graph.missing, [{ arm: "pi-zg", trials: [1] }]);
});

test("summarize measures idle prompt and schema overhead separately from result tokens", () => {
  const summary = summarize([
    sample({
      task: "startup",
      arm: "baseline",
      trial: 1,
      calls: 0,
      queryMs: 0,
      startupMs: 50,
      idlePromptChars: 400,
      idleSchemaChars: 80,
    }),
    sample({
      task: "startup",
      arm: "pi-zg",
      trial: 1,
      calls: 0,
      queryMs: 0,
      startupMs: 55,
      idlePromptChars: 600,
      idleSchemaChars: 160,
    }),
    sample({ task: "exact", arm: "baseline", trial: 1, resultChars: 800 }),
    sample({ task: "exact", arm: "pi-zg", trial: 1, resultChars: 400 }),
  ]);
  assert.equal(estimateTokensFromChars(400), 100);
  assert.equal(summary.tokens.source, "estimated");
  assert.equal(summary.tokens.actualAvailable, false);
  assert.match(summary.tokens.note, /estimated|unavailable/i);
  assert.equal(summary.tokens.idle["pi-zg"].promptTokensEstimate.p50, 150);
  assert.equal(summary.tokens.idle["pi-zg"].schemaTokensEstimate.p50, 40);
  assert.equal(summary.tokens.idle.baseline.promptTokensEstimate.p50, 100);
  assert.equal(summary.tokens.idle.baseline.schemaTokensEstimate.p50, 20);
  assert.equal(summary.tokens.result["pi-zg"].estimatedTokens.p50, 100);
  assert.equal(summary.tokens.result.baseline.estimatedTokens.p50, 200);
  assert.notEqual(summary.tokens.result["pi-zg"].estimatedTokens.p50, 150 + 40 + 100);
  assert.equal(summary.tokens.actualInputTokens["pi-zg"], null);
});

test("summarize labels actual token counts only when every sample provides them", () => {
  const summary = summarize([
    sample({ task: "exact", arm: "baseline", trial: 1, actualInputTokens: 100, actualOutputTokens: 20 }),
    sample({ task: "exact", arm: "pi-zg", trial: 1, actualInputTokens: 90, actualOutputTokens: 15 }),
  ]);
  assert.equal(summary.tokens.source, "actual");
  assert.equal(summary.tokens.actualAvailable, true);
  assert.equal(summary.tokens.actualInputTokens.baseline?.p50, 100);
  assert.equal(summary.tokens.actualOutputTokens["pi-zg"]?.p50, 15);
  const mixed = summarize([
    sample({ task: "exact", arm: "baseline", trial: 1, actualInputTokens: 100 }),
    sample({ task: "exact", arm: "pi-zg", trial: 1 }),
  ]);
  assert.equal(mixed.tokens.source, "mixed");
  assert.equal(mixed.tokens.actualAvailable, true);
});
