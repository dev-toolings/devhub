import { createHash } from "node:crypto";
import { createReadStream, lstatSync, readFileSync, readlinkSync, realpathSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { DevHubError, type EnvironmentRepo, type Executor, type MissionChanges } from "@devhub/contracts";
import { gitObjectId, gitRun } from "../git";
import { redactLogLine } from "../operations/logger";

type Change = MissionChanges["repos"][number]["files"][number];
type LocalFile = { path: string; status: string; fingerprint: string };
export type Baseline = Record<string, Record<string, string>>;
const unreadable = () => new DevHubError("Cannot verify all repository changes", "revision_unavailable", 409);
const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const privateFile = /(?:^|\/)(?:\.env(?:\..*)?|\.npmrc|\.netrc|\.ssh|\.git|id_(?:rsa|ed25519)|secrets?|credentials(?:\..*)?|.*\.(?:key|pem|p12|pfx))($|\/)/i;
const limit = 128 * 1024;

async function readGit(run: Executor, repo: EnvironmentRepo, args: string[], maxOutputBytes = 2_097_152) {
  const result = await gitRun(run, ["-C", repo.path, ...args], { maxOutputBytes });
  if (result.code !== 0 || result.stdout.includes("\ufffd")) throw unreadable();
  return result.stdout;
}

function localPath(repo: EnvironmentRepo, path: string) {
  const full = join(repo.path, path);
  if (!path || relative(repo.path, full) !== path || path.startsWith("../") || /[\x00-\x1f]/.test(path)) throw unreadable();
  return full;
}

// Porcelain v2 includes both index object IDs and modes. The worktree needs a
// separate content digest: a second unstaged edit has exactly the same flags.
async function localFiles(run: Executor, repo: EnvironmentRepo): Promise<LocalFile[]> {
  const status = await readGit(run, repo, ["status", "--porcelain=v2", "-z", "--no-renames", "--untracked-files=all"]);
  const entries: LocalFile[] = [];
  for (const record of status.split("\0").filter(Boolean)) {
    const untracked = record.startsWith("? ");
    if (!untracked && !record.startsWith("1 ")) throw unreadable();
    const path = untracked ? record.slice(2) : record.split(" ").slice(8).join(" ");
    const full = localPath(repo, path);
    const stat = lstatSync(full, { throwIfNoEntry: false });
    const hash = createHash("sha256").update(record).update("\0");
    if (stat) {
      if (realpathSync(dirname(full)) !== dirname(full)) throw unreadable();
      if (stat.isSymbolicLink()) hash.update(readlinkSync(full));
      else if (stat.isFile()) {
        for await (const chunk of createReadStream(full)) hash.update(chunk);
      } else throw unreadable();
    } else if (!record.slice(2, 4).includes("D")) throw unreadable();
    entries.push({ path, status: untracked ? "??" : record.slice(2, 4), fingerprint: hash.digest("hex") });
  }
  return entries;
}

export async function snapshot(run: Executor, repos: EnvironmentRepo[]) {
  if (!repos.length) throw unreadable();
  const states = await Promise.all(repos.map(async (repo) => {
    if (!repo.prepared || repo.removed || !repo.head || !gitObjectId.test(repo.head) || !gitObjectId.test(repo.sha)) throw unreadable();
    const files = await localFiles(run, repo);
    return { repo, files, fingerprint: digest([repo.head, files]) };
  }));
  const fingerprints = Object.fromEntries(states.map(({ repo, fingerprint }) => [repo.name, fingerprint]));
  const baseline: Baseline = Object.fromEntries(states.map(({ repo, files }) => [repo.name, Object.fromEntries(files.map(f => [f.path, f.fingerprint]))]));
  return { revision: digest(fingerprints), fingerprints, baseline, states };
}

export async function changesFor(run: Executor, current: Awaited<ReturnType<typeof snapshot>>, initial?: Baseline, copied: string[] = []): Promise<MissionChanges> {
  const repos: MissionChanges["repos"] = [];
  let remaining = 512 * 1024;
  for (const { repo, files: local } of current.states) {
    const head = repo.head!, base = repo.sha;
    const files: Change[] = [];
    const commits = (await readGit(run, repo, ["log", "--format=%h %s", "-100", base + ".." + head, "--"]))
      .split("\n").filter(Boolean).map(line => redactLogLine(line));
    const committed = await readGit(run, repo, ["diff", "--no-renames", "--name-only", "-z", base, head, "--"]);
    for (const path of committed.split("\0").filter(Boolean)) files.push({ path, stage: "committed" });
    for (const { path, status, fingerprint } of local) {
      const prior = initial?.[repo.name]?.[path];
      const before = prior ? prior === fingerprint ? "unchanged" as const : "edited" as const : undefined;
      if (status === "??") files.push({ path, stage: "untracked", before });
      else {
        if (status[0] !== ".") files.push({ path, stage: "staged", before });
        if (status[1] !== ".") files.push({ path, stage: "local", before });
      }
    }
    for (const file of files) {
      if (privateFile.test(file.path) || copied.includes(repo.name + "/" + file.path)) { file.omitted = "private"; continue; }
      if (remaining <= 0) { file.omitted = "large"; continue; }
      let diff: string;
      if (file.stage === "untracked") {
        const path = localPath(repo, file.path);
        const info = lstatSync(path);
        if (!info.isFile() || realpathSync(path) !== path) { file.omitted = "private"; continue; }
        if (info.size > limit) { file.omitted = "large"; continue; }
        diff = readFileSync(path, "utf8");
      } else {
        const args = file.stage === "committed" ? [base, head] : file.stage === "staged" ? ["--cached", head] : [];
        try {
          diff = await readGit(run, repo, ["diff", "--no-color", "--no-renames", ...args, "--", ":(literal)" + file.path], limit);
        } catch (error) {
          if (!(error instanceof DevHubError && error.code === "output_limit")) throw error;
          file.omitted = "large"; continue;
        }
      }
      if (/\0|\ufffd|^Binary files .* differ$/m.test(diff)) { file.omitted = "binary"; continue; }
      if (diff.length > remaining) { file.omitted = "large"; continue; }
      file.diff = diff.split("\n").map(line => redactLogLine(line)).join("\n");
      remaining -= diff.length;
    }
    repos.push({ name: repo.name, base, head, commits, files });
  }
  return { revision: current.revision, repos };
}
