import { strict as assert } from "node:assert";
import { test } from "node:test";
import { configErrors, loadSettingsConfig, parseConfig } from "./config.ts";
import { mockConfig } from "./test-helpers.ts";

const rawExample = {
  router: mockConfig.router,
  fast: mockConfig.fast,
  strong: mockConfig.strong,
  judge: mockConfig.judge,
  critics: mockConfig.critics,
  defaultAuthor: mockConfig.defaultAuthor,
};

test("loadSettingsConfig reads fusion section from Pi settings and applies default timeout", () => {
  const loaded = loadSettingsConfig({ theme: "dark", fusion: rawExample });
  assert.equal(loaded.timeoutMs, 15000);
  assert.deepEqual(loaded.fast, mockConfig.fast);
  assert.throws(
    () => loadSettingsConfig({ theme: "dark" }),
    /Missing "fusion" configuration/,
  );
  assert.throws(() => parseConfig(undefined), /Missing "fusion" configuration/);
});

test("new-file review evidence remains opt-in and requires a boolean", () => {
  const cases: Array<[unknown, boolean]> = [
    [{ includeUntracked: true }, true],
    [{ includeUntracked: "true" }, false],
    [[], false],
  ];
  for (const [value, valid] of cases) {
    const raw = { ...rawExample, reviewEvidence: value };
    if (valid)
      assert.equal(parseConfig(raw).reviewEvidence?.includeUntracked, true);
    else assert.throws(() => parseConfig(raw), /reviewEvidence/);
  }
});

test("budget fields are optional and invalid settings fail at load", () => {
  const cases: Array<[unknown, boolean]> = [
    [{ maxReviewerCalls: 0, maxTaskCostUsd: 0.5, maxReviewMs: 25 }, true],
    [{ maxReviewerCalls: -1 }, false],
    [{ maxReviewerCalls: 1.2 }, false],
    [{ maxTaskCostUsd: 0 }, false],
    [{ maxTaskCostUsd: "1" }, false],
    [{ maxReviewMs: -10 }, false],
  ];
  for (const [budget, valid] of cases) {
    const raw = { ...rawExample, budget };
    if (valid) assert.deepEqual(parseConfig(raw).budget, budget);
    else assert.throws(() => parseConfig(raw), /budget/);
  }
  assert.ok(configErrors({ ...rawExample, $schema: "x" }).length > 0);
});
