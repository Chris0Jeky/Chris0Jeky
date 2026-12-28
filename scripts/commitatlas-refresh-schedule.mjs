import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HOUR = 3_600_000;
/** A scheduled run leaves cards younger than this alone, so the spare runs only act after a miss. */
export const FRESH_HOURS = 8;
/** Misses are only worth a failure mail once the cards are older than this. */
export const OVERDUE_HOURS = 36;
/** GitHub was slow, busy or had used up the shared machine's anonymous request allowance. */
export const TRANSIENT_FAILURES = Object.freeze(["github_unavailable", "github_timeout", "github_rate_limited"]);

/** Someone asking for a refresh always gets one; the schedule waits until the cards are due. */
export function isRefreshDue({ event, ageHours }) {
  return event !== "schedule" || !(ageHours >= 0 && ageHours < FRESH_HOURS);
}

/** Decides whether a missed scheduled refresh is worth a person's attention. */
export function judgeMiss({ failureCode, ageHours }) {
  if (!TRANSIENT_FAILURES.includes(failureCode)) {
    return { fail: true, message: `The refresh failed with ${failureCode || "an unclassified error"}, which trying again will not fix.` };
  }
  if (!(ageHours >= 0 && ageHours < OVERDUE_HOURS)) {
    return { fail: true, message: `GitHub has not answered (${failureCode}) and the cards are over ${OVERDUE_HOURS} hours old or have no readable date.` };
  }
  return { fail: false, message: `GitHub did not answer (${failureCode}). The last good cards, ${Math.floor(ageHours)} hours old, stay up and the next scheduled run tries again.` };
}

/** NaN when the committed manifest is missing or unreadable, which a refresh can repair, so it counts as due. */
export function snapshotAgeHours(root, now = Date.now()) {
  try {
    const manifest = JSON.parse(fs.readFileSync(path.join(root, "assets/commitatlas/manifest.json"), "utf8"));
    return (now - Date.parse(manifest.generatedAt)) / HOUR;
  } catch {
    return Number.NaN;
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const ageHours = snapshotAgeHours(process.cwd());
  if (process.argv[2] === "due") {
    const due = isRefreshDue({ event: process.env.GITHUB_EVENT_NAME, ageHours });
    console.log(`The committed cards are ${Number.isFinite(ageHours) ? ageHours.toFixed(1) : "an unknown number of"} hours old: ${due ? "refreshing" : "still fresh, nothing to do"}.`);
    fs.appendFileSync(process.env.GITHUB_OUTPUT, `due=${due}\n`);
  } else if (process.argv[2] === "missed") {
    const { fail, message } = judgeMiss({ failureCode: process.env.FAILURE_CODE, ageHours });
    console.log(`::${fail ? "error" : "warning"}::${message}`);
    if (fail) process.exitCode = 1;
  } else {
    throw new Error("Expected due or missed");
  }
}
