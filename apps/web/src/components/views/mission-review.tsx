import * as React from "react";
import type { MissionChanges } from "@devhub/contracts";
import { assignMission, errorMessage, getChanges, getMissionLogs, reviewMission, runSuite, type FeatureEnvironment } from "../../lib/api";
import { t } from "../../lib/i18n";
import { useResource } from "../../lib/use-resource";
import { FileTree } from "../file-tree";
import { CodeBlock, languageOf } from "../code-block";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "../ui/tabs";
import { EnvironmentCheckouts, EnvironmentIdle, EnvironmentPreview } from "./environment-details";
import { formatDateTime } from "./shared";
import { LogRow } from "./container-logs";

const tests = {
  running: t("Testing"), succeeded: t("Tests passed"), failed: t("Tests failed"),
  interrupted: t("Tests interrupted"), stale: t("Tests outdated"),
};
const stages = { committed: t("Committed"), staged: t("Staged"), local: t("Unstaged"), untracked: t("Untracked") };
const omitted = { private: t("Private file"), large: t("Diff too large"), binary: t("Binary file") };
const decisions = { approve: t("Approved"), changes: t("Changes requested"), submit: t("Awaiting review") };

const blockers = {
  no_suite: t("No compatible suite"), not_tested: t("Not tested"), unverified: t("Version unavailable"), ...tests,
};

function suiteState(env: FeatureEnvironment) {
  if (env.approvalBlock === "unverified") return t("Version unavailable");
  if (!env.suite) return env.testsAvailable === false ? t("No compatible suite") : t("Not tested");
  return tests[env.suite.state];
}

export function MissionBadges({ env }: { env: FeatureEnvironment }) {
  const review = env.reviewState;
  return <div className="flex flex-wrap gap-1.5">
    <Badge variant={env.suite?.state === "succeeded" ? "up" : env.suite?.state === "failed" ? "down" : "outline"}>{suiteState(env)}</Badge>
    {review && <Badge variant={review === "approve" ? "up" : review === "submit" ? "info" : "degraded"}>
      {review === "stale" ? t("Review again") : decisions[review]}
    </Badge>}
    {env.cleanupPending && env.operation?.state !== "running" && <Badge variant="down">{t("Cleanup pending")}</Badge>}
  </div>;
}

function RepositoryDiff({ repo }: { repo: MissionChanges["repos"][number] }) {
  const [picked, pick] = React.useState<string>();
  const paths = [...new Set(repo.files.map(file => file.path))];
  const selected = picked && paths.includes(picked) ? picked : paths[0];
  return <section className="min-w-0 space-y-3">
    <h3 className="break-all font-medium">{repo.name} <code className="text-xs text-muted-foreground">{repo.base.slice(0, 8)}..{repo.head.slice(0, 8)}</code></h3>
    {repo.commits.length > 0 && <ul className="max-h-40 overflow-auto break-words font-mono text-xs">{repo.commits.map(line => <li key={line}>{line}</li>)}</ul>}
    {!selected ? <p>{t("No changes")}</p> : <div className="grid min-w-0 rounded-lg border md:grid-cols-[minmax(12rem,30%)_minmax(0,1fr)]">
      <div className="max-h-72 overflow-auto border-b p-3 md:border-r md:border-b-0"><FileTree files={paths} selected={selected} onSelect={pick} /></div>
      <div className="min-w-0 divide-y">{repo.files.filter(file => file.path === selected).map(file =>
        <section key={file.stage} className="min-w-0">
          <h4 className="break-all p-3 text-xs font-medium">{stages[file.stage]} · {file.path}</h4>
          {file.before && <p className="px-3 text-xs text-muted-foreground">{file.before === "unchanged" ? t("Already changed on attachment") : t("Edited again since attachment")}</p>}
          {file.omitted ? <p className="p-3 text-muted-foreground">{omitted[file.omitted]}</p> :
            <CodeBlock className="max-h-96 overflow-auto p-3" language={languageOf(file.path)}>{file.diff || " "}</CodeBlock>}
        </section>)}</div>
    </div>}
  </section>;
}

function MissionLogs({ id }: { id: string }) {
  const logs = useResource(signal => getMissionLogs(id, signal), id);
  return <div className="space-y-2">
    <Button variant="outline" onClick={logs.reload}>{t("Refresh")}</Button>
    {logs.loading && <p role="status">{t("Loading…")}</p>}
    {logs.error && <p role="alert">{logs.error}</p>}
    {logs.data?.map(({ service, stdout, stderr }) => <section key={service}>
      <h3 className="mb-1 font-medium">{service}</h3>
      {!stdout && !stderr ? <p>{t("No log output")}</p> :
        <ol className="max-h-96 min-w-0 overflow-auto rounded-lg bg-log-panel py-2 text-log-foreground">
          {(["stdout", "stderr"] as const).flatMap(stream => (stream === "stdout" ? stdout : stderr).split("\n").filter(Boolean).map((line, i) => {
            const match = line.match(/^(\d{4}-\d\d-\d\dT\S+Z) (.*)$/);
            return <LogRow key={stream + i} entry={{ stream, time: match?.[1] ?? "", message: match?.[2] ?? line }} showStderr />;
          }))}
        </ol>}
    </section>)}
  </div>;
}

export function MissionReviewPanel({ env, onUpdate }: { env: FeatureEnvironment; onUpdate: (next: FeatureEnvironment) => void }) {
  const [tab, setTab] = React.useState("summary");
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState("");
  const [comment, setComment] = React.useState("");
  const readOnly = !env.mission || env.desired === "destroyed";
  const disabled = busy || env.operation?.state === "running";
  const changes = useResource(signal => getChanges(env.id, signal), tab === "changes" && !readOnly ? env.id : undefined);
  const version = changes.data?.revision;
  const suite = env.suite;
  const canApprove = !!version && version === env.revision && !changes.error && !env.approvalBlock &&
    suite?.state === "succeeded" && suite.revision === version;
  async function run(action: () => Promise<FeatureEnvironment>) {
    setBusy(true);
    setError("");
    try { onUpdate(await action()); }
    catch (failure) { setError(errorMessage(failure)); }
    finally { setBusy(false); }
  }
  return <Tabs value={tab} onValueChange={setTab} className="min-w-0 text-sm">
    <TabsList className="h-auto max-w-full flex-wrap justify-start">
      <TabsTrigger value="summary">{t("Summary")}</TabsTrigger>
      {!readOnly && <TabsTrigger value="changes">{t("Changes")}</TabsTrigger>}
      <TabsTrigger value="tests">{t("Tests")}</TabsTrigger>
      <TabsTrigger value="logs">{t("Logs")}</TabsTrigger>
    </TabsList>
    {busy && <p role="status">{t("In progress")}</p>}
    {error && <p role="alert" className="text-destructive">{error}</p>}
    <TabsContent value="summary" className="min-w-0 space-y-4">
      {!readOnly && <>
        <form className="flex flex-wrap items-end gap-2" onSubmit={event => {
          event.preventDefault();
          const name = String(new FormData(event.currentTarget).get("agent") ?? "").trim();
          if (name) void run(() => assignMission(env.id, { mode: "manual", name }));
        }}>
          <label className="grid min-w-0 gap-1">{t("Assigned agent")}
            <Input key={env.assignment?.name ?? ""} name="agent" defaultValue={env.assignment?.name ?? ""} maxLength={80} required />
          </label>
          <Button variant="outline" disabled={disabled}>{t("Assign")}</Button>
          <Button variant="ghost" type="button" disabled={disabled} onClick={() => void run(() => assignMission(env.id, { mode: "manual", name: null }))}>{t("Unassign")}</Button>
          {env.assignment?.mode === "manual" && <Button variant="ghost" type="button" disabled={disabled} onClick={() => void run(() => assignMission(env.id, { mode: "auto", name: null }))}>{t("Restore automatic assignment")}</Button>}
        </form>
        <p className="break-all text-xs">MCP · <code className="select-all">devhub mcp --project {env.project} --mission {env.mission}</code></p>
      </>}
      {env.lastCheck && <p className="break-all text-xs text-muted-foreground">{t("Last check")} · {env.lastCheck.step} · {t(env.lastCheck.state === "succeeded" ? "Passed" : "Failed")} · {formatDateTime(env.lastCheck.at)}</p>}
      <EnvironmentCheckouts repos={env.repos} />
      <EnvironmentPreview environment={env} available={env.observed === "ready" && env.desired === "running"} />
      <EnvironmentIdle environment={env} />
      {env.reviews?.length ? <ol className="space-y-2 border-t pt-3">{env.reviews.slice().reverse().map(item => <li key={item.at} className="break-words text-xs">
        <strong>{decisions[item.action]}</strong> · {formatDateTime(item.at)} · <code>{item.revision?.slice(0, 8)}</code>
        {item.comment && <p className="mt-1 whitespace-pre-wrap">{item.comment}</p>}
      </li>)}</ol> : null}
    </TabsContent>
    <TabsContent value="changes" className="min-w-0 space-y-4">
      {changes.loading && <p role="status">{t("Loading…")}</p>}
      {changes.error && <p role="alert">{changes.error}</p>}
      {changes.data?.repos.map(repo => <RepositoryDiff key={repo.name} repo={repo} />)}
      {version && version !== env.revision && <p role="alert">{t("The checkout changed. Refresh the comparison.")}</p>}
      <Button variant="outline" onClick={changes.reload}>{t("Refresh")}</Button>
      <div className="space-y-3 border-t pt-4">
        {!canApprove && <p className="text-muted-foreground">{env.approvalBlock && <strong>{blockers[env.approvalBlock]} · </strong>}{t("Approval requires passing tests on the version shown.")}</p>}
        <label className="grid gap-1">{t("Review comment")}<Input value={comment} onChange={e => setComment(e.target.value)} maxLength={2000} /></label>
        <div className="flex flex-wrap gap-2">
          <Button disabled={disabled || !canApprove} onClick={() => void run(() => reviewMission(env.id, { action: "approve", revision: version, comment: comment.trim() || undefined }))}>{t("Approve this version")}</Button>
          <Button variant="outline" disabled={disabled || !comment.trim()} onClick={() => void run(() => reviewMission(env.id, { action: "changes", comment: comment.trim() }))}>{t("Request changes")}</Button>
        </div>
      </div>
    </TabsContent>
    <TabsContent value="tests" className="space-y-3">
      <p>{suiteState(env)} · {formatDateTime(suite?.finishedAt ?? suite?.startedAt)}</p>
      {suite && <p className="break-all font-mono text-xs">{suite.steps.join(" / ")} {suite.code} {suite.revision?.slice(0, 12)}</p>}
      {env.testsAvailable === false ? <p>{t("Configure a compatible test step in the project recipe.")}</p> :
        env.profile === "code" && <p>{t("Test services start on demand and stop after the run. Your checkout stays in place.")}</p>}
      <Button disabled={disabled || env.testsAvailable === false || env.desired !== "running"} onClick={() => void run(() => runSuite(env.id))}>{t("Run tests")}</Button>
      <Button variant="ghost" onClick={() => setTab("logs")}>{t("Logs")}</Button>
    </TabsContent>
    <TabsContent value="logs"><MissionLogs id={env.id} /></TabsContent>
  </Tabs>;
}
