import { execFileSync } from "node:child_process";
import { appendFileSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const repository = "zideliu/CodexPlusPlus";
const branch = "personal-macos";
const workflowPath = ".github/workflows/macos-personal.yml";
const prepareJob = "Sync upstream and prepare frontend";
const maxAttempts = 3;
const macosJobs = new Set([
  "Build x86_64-apple-darwin",
  "Build aarch64-apple-darwin",
  "Rust no-ads and updater tests",
  "Package and verify universal DMG",
]);
const acquisitionFailure = /^The job was not acquired by Runner of type hosted even after multiple attempts\.?$/;
const positiveInteger = value => Number.isSafeInteger(value) && value > 0;
const fullSha = value => typeof value === "string" && /^[a-f0-9]{40}$/.test(value) && value.length === 40;
const skip = reason => ({ retried: false, reason });

function githubApi(method, endpoint, paginate = false) {
  const args = ["api", "--method", method, endpoint, "-H", "X-GitHub-Api-Version: 2026-03-10"];
  if (paginate) args.push("--paginate", "--slurp");
  const output = execFileSync("gh", args, { encoding: "utf8", timeout: 30_000, maxBuffer: 8 * 1024 * 1024 }).trim();
  return output ? JSON.parse(output) : null;
}

function runIsEligible(run) {
  return run?.repository?.full_name === repository
    && run.head_repository?.full_name === repository
    && run.head_branch === branch
    && run.path === workflowPath
    && ["schedule", "workflow_dispatch"].includes(run.event)
    && run.status === "completed" && run.conclusion === "failure"
    && positiveInteger(run.run_number) && fullSha(run.head_sha)
    && positiveInteger(run.run_attempt) && run.run_attempt < maxAttempts;
}

function checkRunId(job) {
  try {
    const url = new URL(job.check_run_url);
    const prefix = `/repos/${repository}/check-runs/`;
    if (url.origin !== "https://api.github.com" || url.search || url.hash || !url.pathname.startsWith(prefix)) return null;
    const id = url.pathname.slice(prefix.length);
    return /^[1-9]\d*$/.test(id) ? id : null;
  } catch {
    return null;
  }
}

export function retryPersonalMacos(event, api = githubApi) {
  const trigger = event?.workflow_run;
  if (event?.action !== "completed" || event.repository?.full_name !== repository
    || event.repository.default_branch !== branch || !positiveInteger(trigger?.id)
    || !positiveInteger(trigger.run_attempt)) return skip("Not a completed run from the personal default branch");
  const runPath = `repos/${repository}/actions/runs/${trigger.id}`;
  const headPath = `repos/${repository}/git/ref/heads/${branch}`;
  const run = api("GET", runPath);
  if (!runIsEligible(run) || run.id !== trigger.id || run.run_attempt !== trigger.run_attempt) {
    return skip("Run is ineligible, already retried, or has reached the three-attempt limit");
  }
  if (api("GET", headPath)?.object?.sha !== run.head_sha) return skip("Personal branch moved after this run");

  // Earlier successful jobs are reused by rerun-failed-jobs, so retain their latest result too.
  const jobs = api("GET", `${runPath}/jobs?filter=all&per_page=100`, true).flatMap(page => page.jobs);
  const latest = new Map();
  for (const job of jobs) {
    if (!positiveInteger(job?.id) || !positiveInteger(job.run_attempt) || job.run_attempt > run.run_attempt) {
      return skip("Incomplete job attempt metadata");
    }
    const previous = latest.get(job.name);
    if (!previous || job.run_attempt > previous.run_attempt || (job.run_attempt === previous.run_attempt && job.id > previous.id)) {
      latest.set(job.name, job);
    }
  }
  if (latest.get(prepareJob)?.conclusion !== "success") return skip("No successfully prepared candidate to reuse");
  const failed = [...latest.values()].filter(job => !["success", "skipped"].includes(job.conclusion));
  if (!failed.length) return skip("No failed macOS jobs");
  for (const job of failed) {
    if (job.status !== "completed" || job.run_attempt !== run.run_attempt
      || !["failure", "cancelled"].includes(job.conclusion) || !macosJobs.has(job.name)
      || !Array.isArray(job.steps) || job.steps.length !== 0
      || !["", null].includes(job.runner_name) || ![0, null].includes(job.runner_id)
      || !job.labels?.some(label => ["macos-15", "macos-15-intel"].includes(label))) {
      return skip("A job ran steps or failed for a reason other than macOS runner acquisition");
    }
    const checkId = checkRunId(job);
    if (!checkId) return skip("Missing trusted check-run annotation address");
    const annotations = api("GET", `repos/${repository}/check-runs/${checkId}/annotations?per_page=100`, true).flat();
    const errors = annotations.filter(annotation => annotation.annotation_level === "failure");
    if (!errors.length || errors.some(annotation => !acquisitionFailure.test(annotation.message?.trim() || ""))) {
      return skip("Failure annotations do not exclusively identify runner acquisition");
    }
  }
  const artifacts = api("GET", `${runPath}/artifacts?per_page=100`, true).flatMap(page => page.artifacts);
  for (const name of [`personal-source-${run.run_number}`, `personal-frontend-${run.run_number}`]) {
    if (!artifacts.some(artifact => artifact.name === name && artifact.expired === false && artifact.size_in_bytes > 0)) {
      return skip("Prepared source or frontend artifacts are missing or expired");
    }
  }

  // A maintainer may have pushed or rerun while annotations were being inspected.
  const current = api("GET", runPath);
  if (!runIsEligible(current) || current.run_attempt !== run.run_attempt || current.head_sha !== run.head_sha
    || api("GET", headPath)?.object?.sha !== run.head_sha) return skip("Run or personal branch changed during inspection");
  api("POST", `${runPath}/rerun-failed-jobs`);
  return { retried: true, runId: run.id, nextAttempt: run.run_attempt + 1, jobs: failed.map(job => job.name) };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const result = retryPersonalMacos(JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH, "utf8")));
    console.log(JSON.stringify(result));
    if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY,
      `## macOS runner recovery\n\n${result.retried ? `Requested attempt ${result.nextAttempt}/${maxAttempts} for run ${result.runId}, reusing its prepared candidate.` : result.reason}\n`);
  } catch (error) {
    console.error(`macOS runner recovery failed: ${error.message}`);
    process.exitCode = 1;
  }
}
