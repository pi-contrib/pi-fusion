import type {
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { configuredRefs, loadSettingsConfig } from "./config.ts";
import { evidence } from "./evidence.ts";
import {
  advance,
  bounded,
  type Config,
  choose,
  FUSION_MODEL_ID,
  FUSION_MODEL_NAME,
  FUSION_PROVIDER,
  FusionTimeoutError,
  lastUser,
  logFailure,
  modelLabel,
  modelName,
  type PhaseUpdate,
  physical,
  renderReviseCard,
  renderStatus,
  review,
  reviseDetails,
  revisionMessage,
  type State,
  setFusionBar,
  type Transition,
  workingLabel,
} from "./fusion.ts";

function isFusionModel(
  model: { provider?: string; id?: string } | undefined,
): boolean {
  return model?.provider === FUSION_PROVIDER && model.id === FUSION_MODEL_ID;
}

function branchState(ctx: ExtensionContext): State | undefined {
  const branch = ctx.sessionManager.getBranch();
  const phase = branch.findLast(
    (e) => e.type === "custom" && e.customType === "fusion.phase",
  );
  const route = branch.findLast(
    (e) =>
      e.type === "custom" &&
      e.customType === "pi.virtual-model-state" &&
      (e.data as { provider?: string })?.provider === FUSION_PROVIDER,
  );
  const base =
    route?.type === "custom"
      ? (route.data as { state: State }).state
      : undefined;
  const update =
    phase?.type === "custom" ? (phase.data as PhaseUpdate) : undefined;
  return base && update?.task === base.task
    ? {
        ...base,
        phase: update.phase,
        author: update.author,
        outcome: update.outcome ?? base.outcome,
        outcomeNote: update.note ?? base.outcomeNote,
        reviewCostUsd: update.reviewCostUsd ?? base.reviewCostUsd,
      }
    : base;
}

export function observedTaskCost(
  ctx: ExtensionContext,
  state: State,
): number | undefined {
  const branch = ctx.sessionManager.getBranch();
  let start = branch.findLastIndex(
    (e) =>
      e.type === "message" &&
      e.message.role === "user" &&
      e.message.timestamp === state.task,
  );
  if (start < 0) {
    // If compaction removed the user message, bound cost to entries after the route state or compaction.
    const routeIdx = branch.findLastIndex(
      (e) =>
        e.type === "custom" &&
        e.customType === "pi.virtual-model-state" &&
        (e.data as { provider?: string; state?: { task?: number } })
          ?.provider === FUSION_PROVIDER &&
        (e.data as { state?: { task?: number } })?.state?.task === state.task,
    );
    const compactionIdx = branch.findLastIndex((e) => e.type === "compaction");
    start = Math.max(routeIdx, compactionIdx);
  }
  if (start < 0) return undefined;
  return branch.slice(start + 1).reduce((total, e) => {
    if (e.type !== "message" || e.message.role !== "assistant") return total;
    const cost = e.message.usage?.cost?.total;
    return (
      total +
      (typeof cost === "number" && Number.isFinite(cost) && cost > 0 ? cost : 0)
    );
  }, state.routingCostUsd ?? 0);
}

export default function (pi: ExtensionAPI) {
  const load = (): Config => loadSettingsConfig(pi.getSettings());
  const availableModels = (ctx: ExtensionContext) =>
    new Set(
      ctx.modelRegistry
        .getAvailable()
        .filter((m) => m.api !== "pi-virtual")
        .map((m) => `${m.provider}/${m.id}`),
    );
  const isRouterAvailable = (
    ctx: ExtensionContext,
    cfg: Config,
    available: ReadonlySet<string>,
  ) =>
    available.has(`${cfg.router.provider}/${cfg.router.id}`) ||
    Boolean(
      ctx.modelRegistry.findOfType?.(
        "classifier",
        cfg.router.provider,
        cfg.router.id,
      ),
    );
  const showReadyBar = (ctx: ExtensionContext) => {
    setFusionBar(ctx, renderStatus(ctx.ui, { kind: "ready" }));
  };
  const activateFusion = (ctx: ExtensionContext) => {
    try {
      const cfg = load();
      const available = availableModels(ctx);
      const missing = configuredRefs(cfg)
        .map((ref) => `${ref.provider}/${ref.id}`)
        .filter((name) => !available.has(name));
      const routerKey = `${cfg.router.provider}/${cfg.router.id}`;
      if (
        !isRouterAvailable(ctx, cfg, available) &&
        !missing.includes(routerKey)
      )
        missing.unshift(routerKey);
      if (missing.length)
        ctx.ui.notify(
          `Fusion config references unavailable models: ${missing.join(", ")}`,
          "warning",
        );
    } catch (error) {
      logFailure(ctx, "invalid configuration", error);
      ctx.ui.notify(
        error instanceof Error ? error.message : String(error),
        "error",
      );
    }
    showReadyBar(ctx);
  };

  pi.registerMessageRenderer?.("fusion.revise", renderReviseCard);

  const disclosed = new Set<string>();
  /** Tell the user once per reviewer model which remote models will see their code. */
  const discloseReviewers = (
    ctx: ExtensionContext,
    cfg: Config,
    state: State,
  ) => {
    const reviewers =
      state.workflow === "cascade"
        ? [cfg.judge]
        : cfg.critics.slice(0, state.reviewerLimit ?? cfg.critics.length);
    const fresh: typeof reviewers = [];
    for (const ref of reviewers) {
      const key = `${ref.provider}/${ref.id}`;
      if (!disclosed.has(key)) {
        disclosed.add(key);
        fresh.push(ref);
      }
    }
    if (!fresh.length) return;
    ctx.ui.notify(
      `Review will share your request, draft, tool output, and Git diffs with ${fresh
        .map((r) => `${modelName(r, ctx.modelRegistry)} (${r.provider})`)
        .join(", ")}.`,
      "info",
    );
  };

  pi.on("session_start", (_event, ctx) => {
    if (isFusionModel(ctx.model)) activateFusion(ctx);
  });

  pi.on("session_tree", (_event, ctx) => {
    if (isFusionModel(ctx.model)) showReadyBar(ctx);
  });

  pi.on("model_select", (event, ctx) => {
    if (isFusionModel(event.model)) activateFusion(ctx);
    else if (isFusionModel(event.previousModel)) {
      setFusionBar(ctx, undefined);
      ctx.ui.setWorkingMessage?.();
    }
  });

  pi.on("thinking_level_select", (_event, ctx) => {
    if (isFusionModel(ctx.model)) showReadyBar(ctx);
  });

  pi.registerVirtualModel<State>({
    provider: FUSION_PROVIDER,
    id: FUSION_MODEL_ID,
    name: FUSION_MODEL_NAME,
    thinkingLevels: ["low", "medium", "high", "xhigh"],
    async route(request, ctx) {
      const cfg = load();
      if (request.reason === "direct")
        return {
          model: physical(ctx, cfg[cfg.defaultAuthor]),
          thinkingLevel: request.thinkingLevel,
        };
      const user = lastUser(request.messages);
      const existing = branchState(ctx) ?? request.state;
      // Extension-authored revision messages are continuations, not new human tasks.
      const fresh =
        request.reason === "user" &&
        user &&
        (!existing || user.timestamp !== existing.task);
      const select = async () =>
        user ? await choose(ctx, cfg, request, user) : undefined;
      const state = fresh
        ? await select()
        : (existing ?? (user ? await select() : undefined));
      if (!state) throw new Error("Fusion needs a user request");
      const model = physical(ctx, state.author);
      const authorName = modelLabel(state.author, cfg, ctx.modelRegistry);
      const stage = state.phase === "revision" ? "revising" : "drafting";
      // Hide the above-editor widget while streaming so Pi's working border is the single live status line.
      setFusionBar(ctx, undefined);
      ctx.ui.setWorkingMessage?.(
        workingLabel({ kind: stage, model: authorName }),
      );
      return {
        model,
        thinkingLevel: request.thinkingLevel,
        state: fresh || !existing ? state : undefined,
      };
    },
  });

  pi.on("agent_before_settle", async (event, ctx) => {
    if (!isFusionModel(ctx.model)) return;
    const state = branchState(ctx);
    if (!state) return;
    if (event.outcome === "error") {
      // A finished task keeps its result; a later direct or continuation run
      // that fails must not overwrite it.
      if (state.phase === "done") return;
      // Keep the phase so a retry or continuation that completes is still
      // reviewed (draft) or settled (revision); only record the failure.
      const data: PhaseUpdate = {
        task: state.task,
        phase: state.phase,
        author: state.author,
        outcome: "error",
        note: "Run failed",
        reviewCostUsd: state.reviewCostUsd,
      };
      return {
        entries: [
          ...event.entries,
          { type: "custom" as const, customType: "fusion.phase", data },
        ],
        continue: false,
      };
    }
    if (event.outcome !== "completed") return;
    if (state.phase === "revision") {
      const data: PhaseUpdate = {
        task: state.task,
        phase: "done",
        author: state.author,
        outcome: "revised",
        note: state.outcomeNote ?? "Revised after review",
        reviewCostUsd: state.reviewCostUsd,
      };
      return {
        entries: [
          ...event.entries,
          { type: "custom" as const, customType: "fusion.phase", data },
        ],
        continue: false,
      };
    }
    if (state.phase !== "draft") return;
    let cfg: Config;
    try {
      cfg = load();
    } catch (error) {
      logFailure(ctx, "invalid configuration during settle", error);
      const note = error instanceof Error ? error.message : String(error);
      ctx.ui.notify(note, "error");
      const data: PhaseUpdate = {
        task: state.task,
        phase: "done",
        author: state.author,
        outcome: "degraded",
        note: "Invalid Fusion configuration",
      };
      return {
        entries: [
          ...event.entries,
          { type: "custom" as const, customType: "fusion.phase", data },
        ],
        continue: false,
      };
    }
    const spent = observedTaskCost(ctx, state);
    const overBudget =
      state.workflow !== "single" &&
      cfg.budget?.maxTaskCostUsd !== undefined &&
      spent !== undefined &&
      spent >= cfg.budget.maxTaskCostUsd;
    const proof =
      state.workflow === "single" || overBudget
        ? ""
        : await evidence(
            pi,
            ctx,
            state,
            cfg.reviewEvidence?.includeUntracked ?? false,
          );
    const criticCount = Math.min(
      cfg.critics.length,
      state.reviewerLimit ?? cfg.critics.length,
    );
    const reviewTarget =
      state.workflow === "cascade"
        ? modelLabel(cfg.judge, cfg, ctx.modelRegistry)
        : `${criticCount} ${criticCount === 1 ? "critic" : "critics"}`;
    if (state.workflow !== "single" && !overBudget) {
      discloseReviewers(ctx, cfg, state);
      setFusionBar(ctx, undefined);
      ctx.ui.setWorkingMessage?.(
        workingLabel({
          kind: "reviewing",
          target: reviewTarget,
        }),
      );
    }
    let transition: Transition;
    if (overBudget) {
      transition = {
        phase: "done",
        author: state.author,
        outcome: "skipped",
        note: `Review skipped (cost limit ~$${spent?.toFixed(2)} / $${cfg.budget?.maxTaskCostUsd?.toFixed(2)})`,
      };
    } else if (state.workflow === "single") {
      transition = advance(state, cfg, {});
    } else if (cfg.budget?.maxReviewMs !== undefined) {
      try {
        transition = await bounded(
          (signal) => review(ctx, cfg, state, proof, signal),
          ctx.signal,
          cfg.budget.maxReviewMs,
        );
      } catch (error) {
        if (ctx.signal?.aborted) throw error;
        const timedOut = error instanceof FusionTimeoutError;
        logFailure(ctx, timedOut ? "review timed out" : "review failed", error);
        transition = {
          phase: "done",
          author: state.author,
          outcome: "degraded",
          note: timedOut
            ? "Review timed out"
            : `Review failed: ${error instanceof Error ? error.message : String(error)}`,
        };
      }
    } else {
      transition = await review(ctx, cfg, state, proof, ctx.signal);
    }
    const authorName = modelLabel(transition.author, cfg, ctx.modelRegistry);
    const hasPartialFailure = Boolean(transition.failuresList?.length);
    if (transition.outcome === "skipped" || transition.outcome === "degraded") {
      ctx.ui.notify(transition.note, "warning");
      setFusionBar(
        ctx,
        renderStatus(ctx.ui, {
          kind: "warning",
          summary: transition.note,
          detail: `Kept draft by ${authorName}`,
        }),
      );
    } else if (transition.phase === "revision") {
      if (hasPartialFailure)
        ctx.ui.notify(
          `Some reviewers failed: ${transition.failuresList?.join("; ")}`,
          "warning",
        );
      setFusionBar(ctx, undefined);
      ctx.ui.setWorkingMessage?.(
        workingLabel({
          kind: "revising",
          model: authorName,
        }),
      );
    } else if (transition.outcome === "accepted") {
      ctx.ui.notify("Review passed — no changes needed.", "info");
      setFusionBar(
        ctx,
        renderStatus(ctx.ui, { kind: "accepted", model: authorName }),
      );
    } else {
      setFusionBar(
        ctx,
        renderStatus(ctx.ui, {
          kind: "completed",
          model: authorName,
        }),
      );
    }
    const data: PhaseUpdate = {
      task: state.task,
      phase: transition.phase,
      author: transition.author,
      outcome: transition.outcome,
      note: transition.note,
      reviewCostUsd: transition.reviewCostUsd,
    };
    const entries = [
      ...event.entries,
      { type: "custom" as const, customType: "fusion.phase", data },
    ];
    if (transition.phase === "revision")
      entries.push({
        type: "custom_message" as const,
        customType: "fusion.revise",
        content: revisionMessage(state, transition),
        display: true,
        details: reviseDetails(
          state,
          transition,
          state.workflow === "cascade" ? 1 : criticCount,
          authorName,
        ),
      } as (typeof entries)[number]);
    // Revision runs in Pi's normal tool-capable loop. This boundary never schedules a second review.
    return { entries, continue: transition.phase === "revision" };
  });

  pi.on("agent_settled", (event, ctx) => {
    if (!isFusionModel(ctx.model)) return;
    ctx.ui.setWorkingMessage?.();
    if (event.aborted) {
      setFusionBar(ctx, renderStatus(ctx.ui, { kind: "cancelled" }));
      return;
    }
    const state = branchState(ctx);
    if (!state) return;
    let cfg: Config | undefined;
    try {
      cfg = load();
    } catch {
      // Fall back to short model ID if config cannot be loaded.
    }
    const authorName = modelLabel(state.author, cfg, ctx.modelRegistry);
    if (state.outcome === "error") {
      setFusionBar(
        ctx,
        renderStatus(ctx.ui, {
          kind: "warning",
          summary: state.outcomeNote ?? "Run failed",
          detail: `${authorName} · Review skipped`,
        }),
      );
    } else if (state.outcome === "degraded" || state.outcome === "skipped") {
      setFusionBar(
        ctx,
        renderStatus(ctx.ui, {
          kind: "warning",
          summary: state.outcomeNote ?? "Review skipped",
          detail: `Kept draft by ${authorName}`,
        }),
      );
    } else if (state.outcome === "accepted") {
      setFusionBar(
        ctx,
        renderStatus(ctx.ui, { kind: "accepted", model: authorName }),
      );
    } else if (state.phase === "revision" || state.outcome === "revised") {
      setFusionBar(
        ctx,
        renderStatus(ctx.ui, { kind: "revised", model: authorName }),
      );
    } else {
      setFusionBar(
        ctx,
        renderStatus(ctx.ui, {
          kind: "completed",
          model: authorName,
        }),
      );
    }
  });
}
