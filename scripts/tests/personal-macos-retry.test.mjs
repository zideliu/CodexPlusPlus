import assert from "node:assert/strict";
import test from "node:test";
import { retryPersonalMacos } from "../retry-personal-macos.mjs";

const repository = "zideliu/CodexPlusPlus";
const runId = 48845908696;
const headSha = "a9b3d16dd7384cfc251b1bc4685510c43572b838";
const runPath = `repos/${repository}/actions/runs/${runId}`;
const headPath = `repos/${repository}/git/ref/heads/personal-macos`;
const sourceName = "personal-source-19";
const frontendName = "personal-frontend-19";

function fixture() {
  const run = {
    id: runId, run_number: 19, run_attempt: 1, status: "completed", conclusion: "failure",
    path: ".github/workflows/macos-personal.yml", head_branch: "personal-macos", head_sha: headSha,
    event: "schedule", repository: { full_name: repository }, head_repository: { full_name: repository },
  };
  const event = {
    action: "completed", repository: { full_name: repository, default_branch: "personal-macos" },
    workflow_run: { id: runId, run_attempt: 1 },
  };
  const names = [
    "Sync upstream and prepare frontend",
    "Rust no-ads and updater tests",
    "Build aarch64-apple-darwin",
    "Build x86_64-apple-darwin",
    "Package and verify universal DMG",
    "Publish tested macOS Release",
  ];
  const ids = [150198103114, 150199268732, 150199268914, 150199268959, 150209053971, 150209054937];
  const jobs = names.map((name, index) => ({
    name, id: ids[index], run_attempt: 1, status: "completed",
    conclusion: index === 0 ? "success" : index < 4 ? "cancelled" : "skipped",
    runner_name: index === 0 ? "GitHub Actions 1000000093" : "", runner_id: index === 0 ? 1 : 0,
    labels: index === 0 || index === 5 ? ["ubuntu-latest"] : ["macos-15"],
    steps: index === 0 ? [{ name: "Merge upstream candidate without pushing", conclusion: "success" }] : [],
    check_run_url: `https://api.github.com/repos/${repository}/check-runs/${ids[index]}`,
  }));
  const annotations = new Map(jobs.slice(1, 4).map(job => [String(job.id), [
    { annotation_level: "failure", message: "The job was not acquired by Runner of type hosted even after multiple attempts" },
    { annotation_level: "notice", message: "Due to capacity constraints, jobs targeting macOS arm64 runners may experience longer queue times." },
  ]]));
  const artifacts = [sourceName, frontendName].map(name => ({ name, expired: false, size_in_bytes: 100 }));
  const state = { run, event, jobs, annotations, artifacts, head: headSha, writes: [], reads: [], runReads: 0, headReads: 0 };
  state.api = (method, endpoint, paginate) => {
    if (method === "POST") {
      assert.equal(endpoint, `${runPath}/rerun-failed-jobs`);
      state.writes.push(endpoint);
      return null;
    }
    assert.equal(method, "GET");
    state.reads.push(endpoint);
    if (endpoint === runPath) {
      state.runReads++;
      return structuredClone(state.runReads === 1 ? state.run : state.currentRun || state.run);
    }
    if (endpoint === headPath) {
      state.headReads++;
      return { object: { sha: state.headReads === 1 ? state.head : state.currentHead || state.head } };
    }
    assert.equal(paginate, true);
    if (endpoint === `${runPath}/jobs?filter=all&per_page=100`) return [{ jobs: state.jobs.slice(0, 2) }, { jobs: state.jobs.slice(2) }];
    if (endpoint === `${runPath}/artifacts?per_page=100`) return [{ artifacts: state.artifacts }];
    const check = endpoint.match(/\/check-runs\/(\d+)\/annotations\?per_page=100$/);
    if (check) return [state.annotations.get(check[1]) || []];
    assert.fail(`Unexpected API read: ${endpoint}`);
  };
  return state;
}

function rejects(edit) {
  const f = fixture();
  edit(f);
  const result = retryPersonalMacos(f.event, f.api);
  assert.equal(result.retried, false, JSON.stringify(result));
  assert.deepEqual(f.writes, []);
  return f;
}

test("run 19's three unassigned macOS capacity failures retry the same run once", () => {
  const f = fixture();
  const result = retryPersonalMacos(f.event, f.api);
  assert.deepEqual(result, {
    retried: true, runId, nextAttempt: 2,
    jobs: ["Rust no-ads and updater tests", "Build aarch64-apple-darwin", "Build x86_64-apple-darwin"],
  });
  assert.deepEqual(f.writes, [`${runPath}/rerun-failed-jobs`]);
});

test("partial native success and earlier successful preparation are reused on the last retry", () => {
  const f = fixture();
  f.run.run_attempt = f.event.workflow_run.run_attempt = 2;
  f.jobs[1].conclusion = f.jobs[3].conclusion = "success";
  const retriedArm = { ...f.jobs[2], id: 150299268914, run_attempt: 2 };
  retriedArm.check_run_url = `https://api.github.com/repos/${repository}/check-runs/${retriedArm.id}`;
  f.annotations.set(String(retriedArm.id), f.annotations.get(String(f.jobs[2].id)));
  f.jobs.push(retriedArm);
  const result = retryPersonalMacos(f.event, f.api);
  assert.equal(result.retried, true);
  assert.equal(result.nextAttempt, 3);
  assert.deepEqual(result.jobs, ["Build aarch64-apple-darwin"]);
  assert.deepEqual(f.writes, [`${runPath}/rerun-failed-jobs`]);
});

test("compiler, test and source failures never retry even alongside a capacity failure", () => {
  for (const name of ["Compile Rust", "Rust personal regression tests", "Merge upstream candidate without pushing"]) {
    rejects(f => {
      const job = name.startsWith("Merge") ? f.jobs[0] : f.jobs[1];
      job.conclusion = "failure";
      job.runner_name = "GitHub Actions assigned";
      job.runner_id = 10;
      job.steps = [{ name, conclusion: "failure" }];
    });
  }
});

test("manual cancellation, unknown infrastructure errors and capacity notices alone never retry", () => {
  rejects(f => { f.run.conclusion = "cancelled"; });
  rejects(f => { f.annotations.set(String(f.jobs[1].id), [{ annotation_level: "failure", message: "The operation was canceled." }]); });
  rejects(f => { f.annotations.set(String(f.jobs[1].id), [{ annotation_level: "notice", message: "macOS capacity constraints" }]); });
  rejects(f => { f.annotations.get(String(f.jobs[1].id)).push({ annotation_level: "failure", message: "Internal server error" }); });
});

test("stale head, stale attempt and the three-attempt limit never retry", () => {
  rejects(f => { f.head = "b".repeat(40); });
  rejects(f => { f.run.run_attempt = 2; });
  rejects(f => { f.run.run_attempt = f.event.workflow_run.run_attempt = 3; });
  rejects(f => { f.run.status = "in_progress"; });
});

test("a head move or manual rerun during annotation inspection cancels recovery", () => {
  rejects(f => { f.currentHead = "b".repeat(40); });
  rejects(f => { f.currentRun = { ...f.run, status: "queued", run_attempt: 2 }; });
});

test("missing or expired prepared source/frontend artifacts prevent a new source snapshot", () => {
  for (const name of [sourceName, frontendName]) {
    rejects(f => { f.artifacts = f.artifacts.filter(artifact => artifact.name !== name); });
    rejects(f => { f.artifacts.find(artifact => artifact.name === name).expired = true; });
  }
  rejects(f => { f.jobs[0].conclusion = "cancelled"; f.jobs[0].steps = []; });
});

test("recovery is scoped to the personal repository, default branch and scheduled/manual workflow", () => {
  rejects(f => { f.event.repository.full_name = "elsewhere/CodexPlusPlus"; });
  rejects(f => { f.event.repository.default_branch = "main"; });
  rejects(f => { f.run.head_repository.full_name = "elsewhere/CodexPlusPlus"; });
  rejects(f => { f.run.head_branch = "main"; });
  rejects(f => { f.run.event = "pull_request"; });
  rejects(f => { f.run.path = ".github/workflows/other.yml"; });
  rejects(f => { f.jobs[1].check_run_url = "https://api.github.com/repos/elsewhere/repo/check-runs/123"; });
});
