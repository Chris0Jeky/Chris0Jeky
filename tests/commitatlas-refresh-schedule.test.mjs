import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { FRESH_HOURS, isRefreshDue, judgeMiss, OVERDUE_HOURS, TRANSIENT_FAILURES } from "../scripts/commitatlas-refresh-schedule.mjs";

const script = fileURLToPath(new URL("../scripts/commitatlas-refresh-schedule.mjs", import.meta.url));
const workflow = readFileSync(new URL("../.github/workflows/commitatlas.yml", import.meta.url), "utf8");

function step(name) {
  const start = workflow.indexOf("      - name: " + name + "\n");
  assert.notEqual(start, -1, "missing step: " + name);
  const end = workflow.indexOf("\n      - ", start + 1);
  return workflow.slice(start, end < 0 ? undefined : end);
}

/** Runs the script the way the workflow does, against cards of a given age. */
function run(mode, ageHours, env) {
  const root = mkdtempSync(path.join(os.tmpdir(), "refresh-schedule-"));
  try {
    mkdirSync(path.join(root, "assets/commitatlas"), { recursive: true });
    writeFileSync(path.join(root, "assets/commitatlas/manifest.json"),
      Number.isFinite(ageHours) ? JSON.stringify({ generatedAt: new Date(Date.now() - ageHours * 3_600_000).toISOString() }) : "broken");
    const output = path.join(root, "output.txt");
    writeFileSync(output, "");
    const result = spawnSync(process.execPath, [script, mode], { cwd: root, encoding: "utf8", env: { ...process.env, GITHUB_OUTPUT: output, ...env } });
    return { status: result.status, text: result.stdout + result.stderr, output: readFileSync(output, "utf8") };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test("spare scheduled runs leave fresh cards alone and pick up after a miss", () => {
  assert.equal(isRefreshDue({ event: "schedule", ageHours: FRESH_HOURS - 0.1 }), false);
  assert.equal(isRefreshDue({ event: "schedule", ageHours: FRESH_HOURS }), true);
  assert.equal(isRefreshDue({ event: "schedule", ageHours: -1 }), true, "a time in the future must not stop refreshes");
  for (const event of ["push", "workflow_dispatch"]) assert.equal(isRefreshDue({ event, ageHours: 0 }), true);
  assert.equal(run("due", 3, { GITHUB_EVENT_NAME: "schedule" }).output, "due=false\n");
  assert.equal(run("due", 12, { GITHUB_EVENT_NAME: "schedule" }).output, "due=true\n");
  assert.equal(run("due", 3, { GITHUB_EVENT_NAME: "push" }).output, "due=true\n");
});

test("an unreadable manifest lets the refresh repair it", () => {
  for (const event of ["schedule", "workflow_dispatch"]) {
    const result = run("due", Number.NaN, { GITHUB_EVENT_NAME: event });
    assert.equal(result.status, 0, result.text);
    assert.equal(result.output, "due=true\n");
  }
  assert.equal(run("missed", Number.NaN, { FAILURE_CODE: "github_timeout" }).status, 1);
});

test("a miss because GitHub is slow or busy only fails once the cards are overdue", () => {
  for (const failureCode of TRANSIENT_FAILURES) {
    const early = run("missed", 13, { FAILURE_CODE: failureCode });
    assert.equal(early.status, 0, early.text);
    assert.match(early.text, /^::warning::GitHub did not answer \(github_\w+\)\. The last good cards, 13 hours old, stay up/);
    const late = run("missed", OVERDUE_HOURS + 1, { FAILURE_CODE: failureCode });
    assert.equal(late.status, 1, late.text);
    assert.match(late.text, /^::error::/);
  }
});

test("a failure that needs a person fails at once", () => {
  for (const failureCode of ["", "invalid_response", "private_data", "github_not_found", "github_forbidden"]) {
    assert.equal(judgeMiss({ failureCode, ageHours: 1 }).fail, true, failureCode);
    assert.equal(run("missed", 1, { FAILURE_CODE: failureCode }).status, 1, failureCode);
  }
  assert.equal(judgeMiss({ failureCode: "github_timeout", ageHours: Number.NaN }).fail, true);
});

test("the workflow hides only a scheduled miss, judges it, and publishes nothing from it", () => {
  assert.match(step("Check out profile repository"), /\n          ref: main$/m);
  const generate = step("Generate public CommitAtlas assets");
  assert.match(generate, /\n        if: steps\.schedule\.outputs\.due == 'true'\n/);
  assert.match(generate, /\n        continue-on-error: \$\{\{ github\.event_name == 'schedule' \}\}\n/);
  assert.equal((workflow.match(/continue-on-error/g) ?? []).length, 1);
  const judge = step("Judge a missed refresh");
  assert.match(judge, /\n        if: steps\.commitatlas\.outcome == 'failure'\n/);
  assert.match(judge, /FAILURE_CODE: \$\{\{ steps\.commitatlas\.outputs\.failure-code \}\}/);
  for (const name of ["Validate complete paired bundle", "Update generated selected work catalog",
    "Version generated CommitAtlas image URLs", "Commit refreshed public assets"]) {
    assert.match(step(name), /\n        if: steps\.commitatlas\.outcome == 'success'\n/, name);
  }
});
