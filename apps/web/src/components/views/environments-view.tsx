import { t } from "../../lib/i18n";
import * as React from "react";
import { AlertCircle, GitBranch, LoaderCircle, Play, Plus, RefreshCw, Square, Trash2 } from "lucide-react";
import type { CreateEnvironmentInput, FeatureEnvironment } from "../../lib/api";
import { createEnvironment, errorMessage, getEnvironment, isAbortError, listEnvironmentRecipes, listEnvironments, removeEnvironment, startEnvironment, stopEnvironment } from "../../lib/api";
import { useResource } from "../../lib/use-resource";
import { Alert, AlertDescription, AlertTitle } from "../ui/alert";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Card } from "../ui/card";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "../ui/dialog";
import { EmptyState, ErrorState } from "../ui/state";
import { Input } from "../ui/input";
import { Label } from "../ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "../ui/select";
import { MissionBadges, MissionReviewPanel } from "./mission-review";
import { useRoute } from "../../lib/router";
import { adoptEnvironment, planEnvironment } from "../../lib/api";
import type { EnvironmentPlan, PublicProject } from "@devhub/contracts";
import { EnvironmentPreview, profileLabel } from "./environment-details";
import { formatDateTime } from "./shared";

const REFRESH_MS = 5000;

const statusStyle: Record<FeatureEnvironment["observed"], { tone: "outline" | "up" | "degraded" | "down" | "info"; label: string }> = {
  creating: { tone: "info", label: t("Creating") },
  starting: { tone: "info", label: t("Starting") },
  ready: { tone: "up", label: t("Ready") },
  degraded: { tone: "degraded", label: t("Degraded") },
  error: { tone: "down", label: t("Error") },
  stopping: { tone: "info", label: t("Stopping") },
  stopped: { tone: "outline", label: t("Stopped") },
  destroying: { tone: "info", label: t("Removing") },
  destroyed: { tone: "outline", label: t("Removed") },
};

function serviceRows(services: string[] = [], containers: NonNullable<FeatureEnvironment["resources"]>["containers"] = []): { name: string; state: string }[] {
  const stateByService = new Map<string, string>();
  for (const container of containers ?? []) stateByService.set(container.service, container.health ?? container.state);
  const names = [...new Set([...services, ...stateByService.keys()])];
  return names.map((name) => ({ name, state: stateByService.get(name) ?? t("Unknown") }));
}

const filters = { all: t("All missions"), active: t("Active"), review: t("Awaiting review"),
  attention: t("Needs attention"), stopped: t("Stopped"), history: t("History"), legacy: t("Without mission") };

export function EnvironmentsView({ projects = [] }: { projects?: PublicProject[] }) {
  const { route, navigate } = useRoute();
  const expandedId = route.environmentId;
  const setExpandedId = (id?: string) => navigate({ ...route, environmentId: id, newMission: false });
  const showCreate = route.newMission;
  const [preview, setPreview] = React.useState<{ plan: EnvironmentPlan; input: CreateEnvironmentInput }>();
  const [adoption, setAdoption] = React.useState<Awaited<ReturnType<typeof adoptEnvironment>>>();
  function resetPreview() { setPreview(undefined); setCreateError(undefined); }
  function setShowCreate(open: boolean) {
    resetPreview();
    setAdoption(undefined);
    navigate({ ...route, newMission: open });
  }
  const actionRevision = React.useRef(0);
  const [actionResults, setActionResults] = React.useState(() => new Map<string, { revision: number; environment: FeatureEnvironment }>());
  const environments = useResource(async (signal) => {
    const revision = actionRevision.current;
    return { revision, items: await listEnvironments(signal) };
  }, "environments", { refreshMs: REFRESH_MS });
  const recipes = useResource(listEnvironmentRecipes, "environment-recipes");
  const [feature, setFeature] = React.useState("");
  const [recipeId, setRecipeId] = React.useState(route.missionProject ?? "");
  const [profile, setProfile] = React.useState<CreateEnvironmentInput["profile"]>();
  const [build, setBuild] = React.useState(false);
  const [createBusy, setCreateBusy] = React.useState(false);
  const [createError, setCreateError] = React.useState<string>();
  const [actionBusy, setActionBusy] = React.useState<Set<string>>(() => new Set());
  const [actionError, setActionError] = React.useState<{ id: string; message: string }>();
  const [removing, setRemoving] = React.useState<FeatureEnvironment>();
  const removeTrigger = React.useRef<HTMLButtonElement | null>(null);
  const listRef = React.useRef<HTMLElement | null>(null);
  const detail = useResource(
    async (signal) => {
      const revision = actionRevision.current;
      return { revision, environment: await getEnvironment(expandedId ?? "", signal) };
    },
    expandedId,
    { refreshMs: REFRESH_MS },
  );

  async function adopt(apply: boolean) {
    resetPreview();
    setCreateBusy(true);
    try { setAdoption(await adoptEnvironment(recipeId, apply)); }
    catch (error) { setCreateError(errorMessage(error)); }
    finally { setCreateBusy(false); }
  }

  async function submitCreate(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!recipeId || !feature.trim() || createBusy) return;
    const form = new FormData(event.currentTarget);
    const mission = String(form.get("mission") ?? "").trim();
    const newBranch = String(form.get("newBranch") ?? "").trim();
    const base = String(form.get("base") ?? "").trim();
    if (!mission) return;
    setCreateBusy(true);
    setCreateError(undefined);
    try {
      if (!preview) {
        const input = {
          project: recipeId, feature: feature.trim(), mission, profile: profile ?? "application",
          ...(newBranch ? { newBranch } : {}), ...(base ? { refs: { "*": base } } : {}),
          build: build && profile !== "code",
        };
        const plan = await planEnvironment(input);
        setPreview({ plan, input: { ...input, idempotencyKey: crypto.randomUUID(),
          refs: Object.fromEntries(plan.repos.map(repo => [repo.name, repo.sha])) } });
        return;
      }
      const result = await createEnvironment(preview.input);
      setPreview(undefined);
      navigate({ ...route, environmentId: result.id, newMission: false }, { replace: true });
      setFeature("");
      setProfile(undefined);
      setBuild(false);
      environments.reload();
    } catch (error) {
      if (!isAbortError(error)) setCreateError(errorMessage(error));
    } finally {
      setCreateBusy(false);
    }
  }

  async function runAction(environment: FeatureEnvironment, action: "start" | "stop" | "remove") {
    setActionBusy((current) => new Set(current).add(environment.id));
    setActionError(undefined);
    try {
      const updated = await (action === "start" ? startEnvironment(environment.id)
        : action === "stop" ? stopEnvironment(environment.id) : removeEnvironment(environment.id));
      const revision = ++actionRevision.current;
      setActionResults((current) => new Map(current).set(environment.id, { revision, environment: updated }));
      if (action === "remove") {
        setExpandedId(undefined);
        setRemoving(undefined);
      }
    } catch (error) {
      if (!isAbortError(error)) setActionError({ id: environment.id, message: errorMessage(error) });
    } finally {
      setActionBusy((current) => {
        const next = new Set(current);
        next.delete(environment.id);
        return next;
      });
      environments.reload();
    }
  }

  const list = environments.data;
  const items = list && list.items.map((item) => {
    const result = actionResults.get(item.id);
    // A poll that began before the action result may still resolve with the old preview.
    return result && result.revision > list.revision ? result.environment : item;
  });
  const recipeOptions = [...new Set([...projects.map(project => project.id), ...(recipes.data ?? []).map(item => item.id)])].sort();
  const shown = items?.filter(item => {
    if (expandedId) return item.id === expandedId;
    if (route.missionProject && route.missionProject !== item.project) return false;
    const haystack = [item.feature, item.mission, item.project, item.assignment?.name].join(" ").toLowerCase();
    if (route.query && !haystack.includes(route.query.trim().toLowerCase())) return false;
    const review = item.reviewState;
    switch (route.missionFilter) {
      case "active": return item.desired === "running";
      case "review": return review === "submit" || review === "stale";
      case "attention": return item.observed === "error" || item.observed === "degraded" || !!item.observationError ||
        item.operation?.state === "failed" || item.suite?.state === "failed" || review === "changes";
      case "stopped": return item.desired === "stopped";
      case "history": return item.desired === "destroyed";
      case "legacy": return !item.mission;
      default: return true;
    }
  }).sort((a,b) => (b.activeAt ?? "").localeCompare(a.activeAt ?? ""));
  const removingBusy = removing !== undefined && actionBusy.has(removing.id);

  return (
    <section ref={listRef} tabIndex={-1} aria-label={t("Missions")} className="mx-auto flex w-full max-w-6xl min-w-0 flex-1 flex-col gap-4 outline-none">
      {expandedId ? <Button className="self-start" variant="ghost" onClick={() => setExpandedId()}>{t("Back to missions")}</Button> :
      <div className="flex min-w-0 flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
        <div className="min-w-0">
          <h2 className="text-sm font-semibold">{t("Missions")}</h2>
          <p className="mt-1 max-w-3xl text-xs leading-5 text-muted-foreground">{t("Use a Git checkout and choose the services the feature needs.")}</p>
        </div>
        <Button type="button" className="min-h-11 sm:min-h-8" disabled={createBusy} onClick={() => setShowCreate(!showCreate)}>
          <Plus aria-hidden="true" />{t("New mission")}
        </Button>
      </div>}

      {!expandedId && <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
        <Input type="search" aria-label={t("Search missions")} placeholder={t("Search missions")} value={route.query ?? ""}
          className="min-w-0 flex-1" onChange={event => navigate({ ...route, query: event.target.value }, { replace: true })} />
        <Select value={route.missionFilter || "all"} onValueChange={filter => navigate({ ...route, missionFilter: filter === "all" ? undefined : filter })}>
          <SelectTrigger aria-label={t("Filter missions")} className="w-full sm:w-48"><SelectValue /></SelectTrigger>
          <SelectContent>{Object.entries(filters).map(([key, label]) => <SelectItem key={key} value={key}>{label}</SelectItem>)}</SelectContent>
        </Select>
        {route.missionProject && <Button variant="outline" onClick={() => navigate({ ...route, missionProject: undefined })}>{route.missionProject} ×</Button>}
      </div>}

      {showCreate ? (
        <Card className="p-4 sm:p-5">
          <form className="grid min-w-0 gap-4 sm:grid-cols-2 md:grid-cols-3 md:items-end" onSubmit={submitCreate} onChange={resetPreview}>
            <div className="grid min-w-0 gap-1.5">
              <Label htmlFor="environment-project">{t("Project or recipe")}</Label>
              <Select name="project" value={recipeId} onValueChange={id => { setRecipeId(id); resetPreview(); setAdoption(undefined); }} disabled={createBusy || recipeOptions.length === 0}>
                <SelectTrigger id="environment-project" className="w-full min-w-0"><SelectValue placeholder={t("Choose a project")} /></SelectTrigger>
                <SelectContent>
                  {recipeOptions.map(id => <SelectItem key={id} value={id}>{projects.find(project => project.id === id)?.name ?? id}</SelectItem>)}
                </SelectContent>
              </Select>
            </div>
            <div className="grid min-w-0 gap-1.5">
              <Label htmlFor="environment-feature">{t("Feature name")}</Label>
              <Input id="environment-feature" name="feature" autoComplete="off" placeholder={t("For example, search-filters")} value={feature} onChange={(event) => setFeature(event.target.value)} disabled={createBusy} required />
            </div>
            <div className="grid min-w-0 gap-1.5">
              <Label htmlFor="environment-profile">{t("Work profile")}</Label>
              <Select
                name="profile"
                value={profile ?? "application"}
                onValueChange={value => { resetPreview(); setProfile(value as keyof typeof profileLabel); }}
                disabled={createBusy}
              >
                <SelectTrigger id="environment-profile" className="w-full min-w-0"><SelectValue /></SelectTrigger>
                <SelectContent>
                  {Object.entries(profileLabel).map(([value, label]) => <SelectItem key={value} value={value}>{label}</SelectItem>)}
                </SelectContent>
              </Select>
            </div>
            <div className="grid min-w-0 gap-1.5">
              <Label htmlFor="environment-mission">{t("Mission key")}</Label>
              <Input id="environment-mission" name="mission" required maxLength={96} pattern="[A-Za-z0-9][A-Za-z0-9_.\-]{0,95}" placeholder="TASK-42" autoComplete="off" spellCheck={false} aria-describedby="environment-mission-scope" disabled={createBusy} />
              <p id="environment-mission-scope" className="text-xs text-muted-foreground">{t("The mission key belongs to the selected project.")}</p>
            </div>
            <div className="grid min-w-0 gap-1.5 self-start">
              <Label htmlFor="environment-branch">{t("New branch (optional)")}</Label>
              <Input id="environment-branch" name="newBranch" autoComplete="off" spellCheck={false} placeholder="feat/search-filters" disabled={createBusy} />
            </div>
            <label className="grid gap-1.5 text-sm">{t("Base revision (optional)")}
              <Input name="base" placeholder="main" disabled={createBusy} />
            </label>
            {preview && <div role="status" className="col-span-full grid gap-2 rounded-lg border bg-muted/30 p-4 text-xs leading-5">
              <strong>{t("Review before starting")}</strong>
              {preview.plan.repos.map(repo => <code key={repo.name} className="break-all">{repo.name} · {repo.ref} · {repo.sha.slice(0, 10)} · {preview.input.newBranch || t("Automatic branch")}</code>)}
              <p>{t("Services")} · {preview.plan.services.join(", ") || (preview.plan.profile === "code" ? t("None") : t("Services defined by Compose"))} · {preview.plan.isolation}</p>
              <p>{t("Data")} · {preview.plan.data.join(", ") || t("None")}</p>
              {preview.plan.profile !== "code" && <p>{t("Internet access")} · {preview.plan.isolation === "shared" ? t("Project network rules") : preview.plan.internet?.join(", ") || t("None")}</p>}
              {preview.plan.routes.map(route => <p key={(route.host ?? "") + route.path}>{route.host}{route.path} · {route.service}:{route.port}</p>)}
              {preview.plan.profile !== "code" && <p>{preview.plan.resources.cpus} CPU · {preview.plan.resources.memoryMiB} MiB</p>}
              <p className={preview.plan.testsAvailable ? "" : "text-destructive"}>{preview.plan.testsAvailable ? t("Tests available") : t("No compatible suite. Approval is blocked.")}</p>
            </div>}
            <div className="flex flex-wrap items-center gap-3 sm:col-span-2 md:col-span-3 md:justify-end">
              {recipeId && projects.some(p => p.id === recipeId) && !recipes.data?.some(r => r.id === recipeId) &&
                <Button type="button" disabled={createBusy} variant="ghost" onClick={() => void adopt(false)}>{t("Inspect project configuration")}</Button>}
              <details><summary className="cursor-pointer text-sm">{t("Advanced")}</summary>
              <label className="flex min-h-11 items-center gap-2 text-sm md:min-h-8">
                <input type="checkbox" checked={build && profile !== "code"} disabled={createBusy || profile === "code"} onChange={(event) => setBuild(event.target.checked)} className="size-4 accent-primary" />
                {t("Build after creation")}
              </label></details>
              <Button type="submit" className="min-h-11 md:min-h-8" disabled={!recipeId || !feature.trim() || createBusy || recipeOptions.length === 0}>
                {createBusy ? <LoaderCircle aria-hidden="true" className="animate-spin" /> : <GitBranch aria-hidden="true" />}{t(preview ? "Create mission" : "Preview mission")}
              </Button>
              <Button type="button" variant="outline" className="min-h-11 md:min-h-8" disabled={createBusy} onClick={() => setShowCreate(false)}>{t("Cancel")}</Button>
            </div>
          </form>
          {adoption && <div className="mt-3 space-y-2 break-words text-sm">
            <p>{t("Services")} · {adoption.services?.join(", ") || t("None")}</p>
            {[...adoption.evidence, ...adoption.unresolved].map(line => <p key={line}>{line}</p>)}
            {adoption.applied ? <p>{t("Configuration saved")}</p> : adoption.unresolved.length ?
              <p>{t("Use Code or complete the recipe with the CLI.")}</p> :
              <Button disabled={createBusy} onClick={() => void adopt(true)}>{t("Save configuration")}</Button>}
          </div>}
          {recipes.error ? <p className="mt-3 text-xs text-muted-foreground">{t("Recipe suggestions are unavailable")}</p> : null}
          {!recipes.loading && !recipes.error && recipeOptions.length === 0 ? <p className="mt-3 text-xs text-muted-foreground">{t("Register a project before creating a mission.")}</p> : null}
          {createError ? <Alert variant="destructive" className="mt-4"><AlertTitle>{t("Mission could not be prepared")}</AlertTitle><AlertDescription>{createError}
            {!preview && profile !== "code" && <Button type="button" className="mt-2" variant="outline" onClick={() => { setProfile("code"); resetPreview(); }}>{t("Use a Code mission")}</Button>}
          </AlertDescription></Alert> : null}
        </Card>
      ) : null}

      {environments.error && !environments.data ? <ErrorState title={t("Missions could not be loaded")} description={environments.error} action={<Button type="button" variant="outline" onClick={environments.reload}><RefreshCw aria-hidden="true" />{t("Try again")}</Button>} /> : null}
      {environments.loading ? <div role="status" aria-busy="true" className="rounded-xl border p-5 text-sm text-muted-foreground">{t("Loading missions")}</div> : null}
      {environments.error && environments.data ? <Alert variant="destructive"><AlertTitle>{t("Missions could not be refreshed")}</AlertTitle><AlertDescription>{environments.error}</AlertDescription></Alert> : null}
      {!environments.loading && !environments.error && !expandedId && shown?.length === 0 && !showCreate ? (
        <EmptyState title={t("No matching missions")} description={t("Change the filters or start a mission from a project.")} icon={<GitBranch aria-hidden="true" className="size-5" />} action={<Button type="button" onClick={() => setShowCreate(true)}><Plus aria-hidden="true" />{t("New mission")}</Button>} />
      ) : null}

      {expandedId && shown?.length === 0 && <p role="alert">{detail.error || t("Mission unavailable")}</p>}
      {shown && shown.length > 0 ? (
        <ul className={"grid min-w-0 grid-cols-1 gap-3 " + (expandedId ? "" : "lg:grid-cols-2 2xl:grid-cols-3")}>
          {shown.map((environment) => {
            const expanded = expandedId === environment.id;
            const currentEnvironment = expanded && environment.id === detail.data?.environment.id
              && detail.data.revision >= (actionResults.get(environment.id)?.revision ?? 0)
              ? detail.data.environment : environment;
            const services = serviceRows(currentEnvironment.configuration?.services, currentEnvironment.resources?.containers);
            const busy = actionBusy.has(environment.id);
            const transitioning = environment.operation?.state === "running" || ["creating", "starting", "stopping", "destroying"].includes(environment.observed);
            const previewAvailable = !busy && environment.desired === "running" && environment.observed === "ready";
            const canStop = environment.desired === "running" && !transitioning && !["stopped", "destroyed"].includes(environment.observed);
            const canRetry = environment.desired === "running" && ["error", "degraded"].includes(environment.observed);
            const environmentError = currentEnvironment.operation?.error ?? currentEnvironment.observationError;
            const canStart = environment.desired !== "destroyed" && (environment.desired !== "running" || canRetry)
              && !transitioning && environment.observed !== "destroyed" && environmentError?.code !== "manual_step_retry";
            const err = actionError?.id === environment.id ? actionError.message : environmentError?.message;
            const status = statusStyle[currentEnvironment.observed] ?? statusStyle.error;
            return (
              <li key={environment.id} className="min-w-0">
                <Card className="flex h-full min-w-0 flex-col gap-4 p-4 sm:p-5">
                  <div className="flex min-w-0 items-start justify-between gap-3">
                    <div className="min-w-0">
                      <p className="break-words font-medium">{environment.feature}</p>
                      <p className="mt-1 break-words text-xs text-muted-foreground">{environment.project}</p>
                    </div>
                    <Badge variant={status.tone}>{status.label}</Badge>
                  </div>
                  <MissionBadges env={currentEnvironment} />
                  {!expanded && currentEnvironment.reviewedAt && <p className="text-xs text-muted-foreground">
                    {t("Version checked at {time}", { time: formatDateTime(currentEnvironment.reviewedAt) })}
                  </p>}
                  <dl className="grid min-w-0 grid-cols-2 gap-2 text-xs">
                    <div className="min-w-0">
                      <dt className="text-muted-foreground">{t("Mission")}</dt>
                      <dd className="mt-1 break-all font-mono">{currentEnvironment.mission || t("Without mission")}</dd>
                    </div>
                    <div>
                      <dt className="text-muted-foreground">{t("Work profile")}</dt>
                      <dd className="mt-1">{profileLabel[currentEnvironment.profile ?? "application"] ?? t("Unknown")}</dd>
                    </div>
                    {currentEnvironment.mission && <div className="min-w-0">
                      <dt className="text-muted-foreground">{t("Assigned agent")}</dt>
                      <dd className="mt-1 break-all">{currentEnvironment.assignment?.name || t("Unassigned")}</dd>
                    </div>}
                    <div><dt className="text-muted-foreground">{t("Last activity")}</dt>
                      <dd className="mt-1">{formatDateTime(currentEnvironment.activeAt)}</dd></div>
                  </dl>
                  {currentEnvironment.operation?.step ? <p className="break-words text-xs text-muted-foreground">{t("Step")}: {currentEnvironment.operation.step}</p> : null}
                  {err ? <Alert variant="destructive"><AlertCircle aria-hidden="true" /><AlertTitle>{t("Environment action failed")}</AlertTitle><AlertDescription>{environmentError && actionError?.id !== environment.id ? <span className="font-mono">{environmentError.code}: </span> : null}{err}</AlertDescription></Alert> : null}
                  {expanded && detail.error ? <p role="alert" className="text-xs text-destructive">{t("Environment details could not be refreshed")}: {detail.error}</p> : null}
                  {!expanded && previewAvailable && currentEnvironment.preview && <EnvironmentPreview environment={currentEnvironment} available />}
                  {expanded && <>
                    <MissionReviewPanel key={environment.id} env={currentEnvironment} onUpdate={updated => {
                      const revision = ++actionRevision.current;
                      setActionResults(current => new Map(current).set(updated.id, { revision, environment: updated }));
                      detail.reload();
                      environments.reload();
                    }} />
                    <p className="break-all font-mono text-xs text-muted-foreground">{environment.id}</p>
                    {services.length > 0 && currentEnvironment.profile !== "code" && <ul className="flex flex-wrap gap-1.5">
                      {services.map(service => <li key={service.name}><Badge variant="outline">{service.name} · {service.state}</Badge></li>)}
                    </ul>}
                  </>}
                  {expanded && detail.loading ? <p role="status" className="text-xs text-muted-foreground">{t("Loading environment details")}</p> : null}
                  <div className="mt-auto flex flex-wrap items-center gap-2 border-t pt-3">
                    {canStart ? <Button type="button" className="min-h-11 md:min-h-8" disabled={busy} onClick={() => void runAction(environment, "start")}><Play aria-hidden="true" />{t(canRetry ? "Retry" : "Start")}</Button> : null}
                    {canStop ? <Button type="button" variant="outline" className="min-h-11 md:min-h-8" disabled={busy} onClick={() => void runAction(environment, "stop")}><Square aria-hidden="true" />{t("Stop")}</Button> : null}
                    <Button type="button" variant="ghost" className="min-h-11 text-muted-foreground hover:text-destructive md:min-h-8" disabled={busy || transitioning || environment.desired === "destroyed" || environment.observed === "destroyed"} onClick={(event) => { removeTrigger.current = event.currentTarget; setRemoving(environment); setActionError(undefined); }}><Trash2 aria-hidden="true" />{t("Remove")}</Button>
                    {!expanded && <Button type="button" variant="outline" className="order-first min-h-11 md:min-h-8" onClick={() => setExpandedId(environment.id)}>{t("Details")}</Button>}
                    <Button type="button" variant="ghost" className="ml-auto min-h-11 md:min-h-8" disabled={busy} onClick={() => { environments.reload(); if (expanded) detail.reload(); }}>{busy ? <LoaderCircle aria-hidden="true" className="animate-spin" /> : <RefreshCw aria-hidden="true" />}{t("Refresh")}</Button>
                  </div>
                </Card>
              </li>
            );
          })}
        </ul>
      ) : null}

      {removing ? (
        <Dialog open onOpenChange={(open) => { if (!open && !removingBusy) setRemoving(undefined); }}>
          <DialogContent onCloseAutoFocus={(event) => { event.preventDefault(); (removeTrigger.current?.isConnected ? removeTrigger.current : listRef.current)?.focus(); }}>
            <DialogHeader>
              <DialogTitle className="break-words">{t("Remove environment resources for {feature}?", { feature: removing.feature })}</DialogTitle>
              <DialogDescription>{t("Services stop and the environment remains in this list with its last inventory. Its worktree, branch, and data volumes are kept.")}</DialogDescription>
            </DialogHeader>
            {actionError?.id === removing.id ? <Alert variant="destructive"><AlertTitle>{t("Environment could not be removed")}</AlertTitle><AlertDescription>{actionError.message}</AlertDescription></Alert> : null}
            <DialogFooter>
              <Button type="button" variant="outline" disabled={removingBusy} onClick={() => setRemoving(undefined)}>{t("Cancel")}</Button>
              <Button type="button" variant="destructive" disabled={removingBusy} onClick={() => void runAction(removing, "remove")}>
                {removingBusy ? <LoaderCircle aria-hidden="true" className="animate-spin" /> : <Trash2 aria-hidden="true" />}{t("Remove")}
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      ) : null}
    </section>
  );
}
