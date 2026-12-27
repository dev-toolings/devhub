import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Catalog } from "../catalog";
import { guardExecutor } from "../guard";
import { execCommand } from "../runtime/executor";
import { Environments } from "./index";
import { handoff } from "./profiles";

const previous = { worktrees: process.env.DEVHUB_WORKTREE_ROOT, recipes: process.env.DEVHUB_RECIPE_DIR };
let root: string, app: string, sources: string, stateDir: string, infraDir: string, recipes: string, worktrees: string;
let catalog: Catalog, environments: Environments;
const calls: string[] = [];
const run = guardExecutor(async (argv, options) => {
  if (argv[0] !== "git") {
    calls.push(argv[0]!);
    throw new Error("Runtime unavailable");
  }
  return execCommand(argv, options);
});
const project = "demo", mission = "TASK-78";
const request = { project, mission, feature: "checkout", profile: "code" as const };
function git(dir: string, ...args: string[]) {
  const cmd = ["git", "--no-optional-locks", "-c", "core.hooksPath=/dev/null", "-c", "commit.gpgSign=false",
    "-c", "user.name=fixture", "-c", "user.email=fixture@example.invalid", ...args];
  const result = Bun.spawnSync(cmd, { cwd: dir });
  if (result.exitCode) throw new Error(result.stderr.toString());
  return result.stdout.toString().trim();
}
function createSource(name: string) {
  const path = join(sources, name);
  mkdirSync(path);
  git(path, "init", "--initial-branch=main");
  writeFileSync(join(path, "file"), "base\n");
  git(path, "add", "file");
  git(path, "commit", "-m", "base");
  return path;
}
function configure(paths: Record<string, string>) {
  writeFileSync(join(recipes, project + ".json"), JSON.stringify({
    version: 1, repositories: Object.fromEntries(Object.entries(paths).map(([name, path]) => [name, { path, ref: "HEAD" }])),
    compose: { repository: "app", files: [{ repository: "app", path: "compose.yml" }] },
  }));
}
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "devhub-mission-"));
  sources = join(root, "sources");
  stateDir = join(root, "state");
  infraDir = join(root, "infra");
  recipes = process.env.DEVHUB_RECIPE_DIR = join(root, "recipes");
  worktrees = process.env.DEVHUB_WORKTREE_ROOT = join(root, "worktrees");
  mkdirSync(sources);
  mkdirSync(recipes);
  app = createSource("shop");
  configure({ app });
  catalog = new Catalog({ stateDir, infraDir });
  catalog.addRoot(sources);
  environments = new Environments({ catalog, run, stateDir, infraDir });
  calls.length = 0;
});
afterEach(() => {
  if (previous.worktrees === undefined) delete process.env.DEVHUB_WORKTREE_ROOT;
  else process.env.DEVHUB_WORKTREE_ROOT = previous.worktrees;
  if (previous.recipes === undefined) delete process.env.DEVHUB_RECIPE_DIR;
  else process.env.DEVHUB_RECIPE_DIR = previous.recipes;
  catalog.close();
  rmSync(root, { recursive: true, force: true });
});

test("a named branch starts at its pinned base, survives removal and conflicts before allocation", async () => {
  const input = { ...request, newBranch: "fix/login", refs: { "*": "main" } };
  const plan = await environments.plan(input);
  expect(plan.repos[0]?.branch).toBe("fix/login");
  expect(existsSync(worktrees)).toBe(false);
  const env = await environments.create(input);
  expect(env).toMatchObject({ provider: "git", observed: "ready", mission, profile: "code" });
  const repo = env.repos[0]!;
  expect(git(repo.path, "branch", "--show-current")).toBe("fix/login");
  expect(git(app, "rev-parse", "fix/login")).toBe(plan.repos[0]!.sha);
  expect((await environments.locate({ here: repo.path })).id).toBe(env.id);
  expect((await environments.stop(env.id)).observed).toBe("stopped");
  expect((await environments.start(env.id)).observed).toBe("ready");
  expect((await environments.destroy(env.id, { removeWorktrees: true })).observed).toBe("destroyed");
  expect(existsSync(repo.path)).toBe(false);
  expect(git(app, "rev-parse", "fix/login")).toBe(repo.sha);
  await expect(environments.create(input)).rejects.toMatchObject({ code: "branch_exists" });
  expect(environments.list()).toHaveLength(1);
  expect(readdirSync(worktrees)).toEqual([]);
  expect(calls.filter((name) => name === "docker")).toEqual([]);
});

test("attachment from a nested directory preserves staged, unstaged and untracked work on forced and ordinary retirement", async () => {
  const path = join(sources, "agent");
  git(app, "worktree", "add", "-b", "agent", path);
  const here = join(path, "src");
  mkdirSync(here);
  writeFileSync(join(path, "file"), "index\n");
  git(path, "add", "file");
  writeFileSync(join(path, "file"), "local\n");
  writeFileSync(join(here, "new"), "keep\n");
  const input = { ...request, worktrees: { "*": here } };
  expect(await environments.identify(here)).toBe(project);
  const plan = await environments.plan(input);
  expect(plan.repos[0]).toMatchObject({ external: true, dirty: true, branch: "agent" });
  const [a, b] = await Promise.all([environments.create(input), environments.create(input)]);
  expect(a.id).toBe(b.id);
  expect(a.repos[0]?.path).toBe(path);
  expect(environments.list()).toHaveLength(1);
  catalog.close();
  catalog = new Catalog({ stateDir, infraDir });
  const resumed = new Environments({ catalog, run, stateDir, infraDir });
  const report = handoff(await resumed.locate({ project, mission }));
  expect(report).toMatchObject({ id: a.id, retained: { externalWorktrees: ["app"] } });
  expect((await resumed.locate({ here })).id).toBe(a.id);
  await expect(resumed.create({ ...input, mission: "other" })).rejects.toMatchObject({ code: "checkout_busy" });
  await expect(resumed.create({ ...input, feature: "wrong" })).rejects.toMatchObject({ code: "mission_conflict" });
  expect((await resumed.destroy(a.id, { removeWorktrees: true, force: true })).operation?.error?.code).toBe("external_worktree");
  expect((await resumed.destroy(a.id)).observed).toBe("destroyed");
  expect(git(path, "show", ":file")).toBe("index");
  expect(readFileSync(join(path, "file"), "utf8")).toBe("local\n");
  expect(readFileSync(join(here, "new"), "utf8")).toBe("keep\n");
  await expect(resumed.locate({ here })).rejects.toMatchObject({ code: "mission_not_found" });
  expect(calls).not.toContain("docker");
});

test("an unregistered approved checkout supports code, rejects a different source and reports branch changes", async () => {
  const other = createSource("other");
  const input = { ...request, worktrees: { "*": other } };
  await expect(environments.create(input)).rejects.toMatchObject({ code: "checkout_mismatch" });
  const project = await environments.identify(other);
  const env = await environments.create({ ...input, project });
  expect(env.observed).toBe("ready");
  git(other, "switch", "-c", "moved");
  expect((await environments.status(env.id)).observationError?.code).toBe("ownership_conflict");
  expect((await environments.start(env.id)).operation?.error?.code).toBe("ownership_conflict");
  expect((await environments.destroy(env.id)).observed).toBe("destroyed");
  expect(git(other, "branch", "--show-current")).toBe("moved");
  expect(calls).not.toContain("docker");
});

test("integration pins both repositories and never changes the contributors on success or conflict", async () => {
  const web = createSource("web");
  configure({ app, web });
  for (const [name, file] of [["fix", "file"], ["feature", "added"], ["conflict", "file"]] as const) {
    git(app, "switch", "-c", name, "main");
    writeFileSync(join(app, file), name);
    git(app, "add", file);
    git(app, "commit", "-m", name);
  }
  git(app, "switch", "main");
  const original = git(app, "show-ref");
  const input = { ...request, refs: { app: "main", web: "HEAD" }, integrate: { app: ["fix", "feature"] } };
  await expect(environments.create({ ...input, integrate: { app: ["fix", "conflict"] } })).rejects.toMatchObject({ code: "integration_conflict" });
  expect(git(app, "show-ref")).toBe(original);
  expect(environments.list()).toHaveLength(0);
  const plan = await environments.plan(input);
  const env = await environments.create(input);
  expect(env.observed).toBe("ready");
  expect(env.repos.map(({ sha }) => sha)).toEqual(plan.repos.map(({ sha }) => sha));
  expect(env.repos[0]?.inputs?.map(({ ref }) => ref)).toEqual(["main", "fix", "feature"]);
  expect(readFileSync(join(env.repos[0]!.path, "added"), "utf8")).toBe("feature");
  expect(readFileSync(join(app, "file"), "utf8")).toBe("base\n");
  expect(git(app, "branch", "--show-current")).toBe("main");
  expect((await environments.destroy(env.id, { removeWorktrees: true })).observed).toBe("destroyed");
  expect(original.split("\n").every((line) => git(app, "show-ref").includes(line))).toBe(true);
  expect(calls).not.toContain("docker");
});

test("mixed ownership retires only the additional checkout made by DevHub", async () => {
  const web = createSource("web");
  configure({ app, web });
  const result = await environments.create({ ...request, worktrees: { app } });
  const managed = result.repos.find((repo) => repo.name === "web")!;
  expect(existsSync(managed.path)).toBe(true);
  expect((await environments.destroy(result.id, { removeWorktrees: true })).observed).toBe("destroyed");
  expect(existsSync(managed.path)).toBe(false);
  expect(git(web, "rev-parse", managed.branch)).toBe(managed.sha);
  expect(readFileSync(join(app, "file"), "utf8")).toBe("base\n");
});

test("manual assignment survives reconnect, removal and restart until explicitly released", async () => {
  const { id } = await environments.create(request);
  const claim = (name: string) => environments.assign(id, { mode: "auto", name }, true).assignment?.name;
  expect(claim("a")).toBe("a");
  expect(claim("b")).toBe("a");
  environments.assign(id, { mode: "manual", name: "b" });
  expect(claim("a")).toBe("b");
  environments.assign(id, { mode: "manual", name: null });
  catalog.close();
  catalog = new Catalog({ stateDir, infraDir });
  environments = new Environments({ catalog, run, stateDir, infraDir });
  expect(claim("a")).toBeNull();
  environments.assign(id, { mode: "auto", name: null });
  expect(claim("a")).toBe("a");
  const second = await environments.create({ ...request, mission: "other" });
  expect(second.assignment).toBeUndefined();
});

test("strict review checks the same content across repositories, including uncommitted changes", async () => {
  const web = createSource("web");
  configure({ app, web });
  writeFileSync(join(app, "file"), "prior\n");
  const { id } = await environments.create({ ...request, worktrees: { app, web } });
  const first = await environments.changes(id);
  expect(first.repos[0]?.files[0]?.before).toBe("unchanged");
  await expect(environments.review(id, { action: "approve", revision: first.revision })).rejects.toMatchObject({ code: "tests_required" });
  writeFileSync(join(app, "file"), "edited\n");
  git(app, "add", "file");
  writeFileSync(join(app, "file"), "working\n");
  writeFileSync(join(web, "new file"), "new\n");
  writeFileSync(join(web, ".env.local"), "private fixture");
  const second = await environments.changes(id);
  expect(second.repos[0]?.files.map(f => f.stage)).toEqual(["staged", "local"]);
  expect(second.repos[0]?.files[1]?.before).toBe("edited");
  expect(second.repos[1]?.files.find(f => f.path === "new file")?.diff).toContain("new");
  expect(JSON.stringify(second)).not.toContain("private fixture");
  expect(second.revision).not.toBe(first.revision);
  await environments.review(id, { action: "changes", comment: "Recheck totals" });
  expect(handoff(await environments.status(id)).review?.comment).toBe("Recheck totals");
  expect(() => environments.test(id)).toThrow("No compatible test suite");
  expect(calls).not.toContain("docker");
});

test("Code tests use the same local files, clean up on failure and bind approval to the tested revision", async () => {
  const file = join(app, "file");
  const model = { services: { api: { image: "alpine:3", networks: { default: {} } } }, networks: { default: {} } };
  writeFileSync(join(app, "compose.yml"), JSON.stringify(model));
  writeFileSync(join(recipes, project + ".json"), JSON.stringify({
    version: 1, repositories: { app: { path: app, ref: "HEAD" } },
    compose: { repository: "app", files: [{ repository: "app", path: "compose.yml" }], services: ["api"] },
    steps: [{ id: "suite", phase: "test", service: "api", argv: ["run-suite"] }],
  }));
  let id = "", state = "", attempts = 0, cleanups = 0;
  const host = new Environments({ catalog, stateDir, infraDir, run: async (argv, options) => {
    if (argv[0] !== "docker") return run(argv, options);
    const [command, sub] = argv.slice(4);
    const output = (stdout = "", code = 0) => ({ code, stdout, stderr: "" });
    if (command === "info") return output(root);
    if (command === "compose") {
      if (sub === "version") return output("2.34.0");
      if (argv.includes("config")) return output(argv.includes("/dev/null") ?
        readFileSync(argv[argv.indexOf("-f") + 1]!, "utf8") : JSON.stringify(model));
      if (argv.includes("up")) state = "running";
    }
    if (command === "ps" && state) return output("runner");
    if (command === "container" && sub === "inspect") return output(argv.includes("{{json .Config.Env}}") ? "[]" :
      ["runner", "/api", "api", state, "", "sha256:image", id, "devhub-" + id].join("\t"));
    if (command === "image") return output("null");
    if (command === "exec") {
      attempts++;
      if (attempts === 3) writeFileSync(file, "changed while testing");
      return output("suite output", attempts === 1 ? 1 : 0);
    }
    if (command === "stop") state = "exited";
    if (command === "volume" && sub === "rm") throw new Error("named volume deletion");
    if (command === "rm") { expect(state).toBe("exited"); state = ""; cleanups++; }
    return output();
  } });
  const input = { ...request, worktrees: { app } };
  expect((await host.plan(input)).testsAvailable).toBe(true);
  const created = await host.create(input);
  id = created.id;
  const previousLimit = process.env.DEVHUB_FEATURE_MAX_ACTIVE;
  const otherId = "ef-" + "0".repeat(32);
  try {
    process.env.DEVHUB_FEATURE_MAX_ACTIVE = "1";
    const source = catalog.getRecord<Record<string, unknown>>("feature_environments", id)!;
    catalog.putRecord("feature_environments", otherId, { ...source, id: otherId, mission: "other", cleanupPending: true });
    expect((await host.test(id)).operation?.error?.code).toBe("capacity_active");
    expect(attempts).toBe(0);
  } finally {
    catalog.deleteRecord("feature_environments", otherId);
    if (previousLimit === undefined) delete process.env.DEVHUB_FEATURE_MAX_ACTIVE;
    else process.env.DEVHUB_FEATURE_MAX_ACTIVE = previousLimit;
  }
  writeFileSync(file, "first edit");
  const failed = await host.test(id);
  expect(failed.operation?.error?.code).toBe("step_failed");
  expect(failed.suite?.state).toBe("failed");
  expect(cleanups).toBe(1);
  writeFileSync(file, "corrected");
  const success = await host.test(id);
  expect(success).toMatchObject({ id, profile: "code", suite: { state: "succeeded", steps: ["suite"] } });
  expect(success.repos[0]?.path).toBe(app);
  expect(cleanups).toBe(2);
  expect((await host.logs(id))[0]?.stdout).toContain("suite output");
  const decision = { action: "approve" as const, revision: success.revision };
  expect((await host.review(id, decision)).reviews?.at(-1)?.action).toBe("approve");
  writeFileSync(file, "corrected again");
  await expect(host.review(id, decision)).rejects.toMatchObject({ code: "revision_changed" });
  const stale = await host.status(id);
  expect(stale.suite?.state).toBe("stale");
  expect(stale.reviewState).toBe("stale");
  expect(handoff(stale).approvalBlock).toBe("stale");
  expect(stale.reviews?.at(-1)?.invalidatedAt).toBeTruthy();
  expect((await host.test(id)).suite?.state).toBe("stale");
  expect(cleanups).toBe(3);
  const final = await host.test(id);
  expect(final.repos[0]?.branch).toBe(created.repos[0]?.branch);
  expect(final.suite?.state).toBe("succeeded");
  expect(cleanups).toBe(4);
  expect(readFileSync(file, "utf8")).toBe("changed while testing");
  expect(host.list()).toHaveLength(1);
  git(app, "add", "file");
  git(app, "commit", "-m", "correction");
  const committed = await host.changes(id);
  expect(committed.repos[0]?.commits[0]).toContain("correction");
  expect(committed.repos[0]?.files[0]?.stage).toBe("committed");
  expect((await host.test(id)).suite?.state).toBe("succeeded");
  expect((await host.review(id, { action: "approve", revision: committed.revision })).reviewState).toBe("approve");
}, 30000);
