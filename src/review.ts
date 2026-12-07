import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { bounded, chat, logFailure, parseJson } from "./model.ts";
import { criticPrompt, judgePrompt, revisePrompt } from "./prompts.ts";
import type { Config, ReviseDetails, State, Transition } from "./types.ts";

function isEmptyFinding(value: string): boolean {
  const normalized = value
    .trim()
    .toLowerCase()
    .replace(/[.!]+$/, "");
  return (
    normalized === "" ||
    normalized === "none" ||
    normalized === "no findings" ||
    normalized === "no issues" ||
    normalized === "no issues found" ||
    normalized === "no defects" ||
    normalized === "no defects found" ||
    normalized === "lgtm"
  );
}

/** Models often send `null`, `""` or `[]` for "nothing to report". */
function hasNoFindings(value: unknown): boolean {
  return (
    value === undefined ||
    value === null ||
    (typeof value === "string" && isEmptyFinding(value)) ||
    (Array.isArray(value) && value.length === 0)
  );
}

export function advance(
  state: State,
  config: Config,
  result: {
    decision?: string;
    findings?: string;
    findingsList?: string[];
    failures?: string[];
    reviewCostUsd?: number;
  },
): Transition {
  if (state.phase !== "draft")
    return {
      phase: "done",
      author: state.author,
      note: "Review limit reached",
    };
  if (state.workflow === "single")
    return { phase: "done", author: state.author, note: "Single complete" };
  const failures = result.failures ?? [];
  const findingsList =
    result.findingsList ??
    (result.findings?.trim() ? [result.findings.trim()] : []);
  const reviewCostUsd = result.reviewCostUsd;
  if (state.workflow === "cascade") {
    if (result.decision === "accept")
      return {
        phase: "done",
        author: state.author,
        note: "Review passed",
        outcome: "accepted",
        reviewCostUsd,
      };
    if (result.decision === "escalate") {
      const feedback = result.findings?.trim() || "Judge requested escalation";
      return {
        phase: "revision",
        author: config.strong,
        feedback,
        note: "Review requested changes",
        outcome: "revised",
        reviewCostUsd,
        findingsList: findingsList.length ? findingsList : [feedback],
        failuresList: [],
      };
    }
    return {
      phase: "done",
      author: state.author,
      note: `Judge could not complete: ${failures.join("; ") || "invalid decision"}`,
      outcome: "degraded",
      reviewCostUsd,
      failuresList: failures,
    };
  }
  if (!findingsList.length) {
    if (failures.length)
      return {
        phase: "done",
        author: state.author,
        note: `Review could not complete: ${failures.join("; ")}`,
        outcome: "degraded",
        reviewCostUsd,
        failuresList: failures,
      };
    return {
      phase: "done",
      author: state.author,
      note: "Review passed",
      outcome: "accepted",
      reviewCostUsd,
    };
  }
  return {
    phase: "revision",
    author: state.author,
    feedback: [
      result.findings || findingsList.join("\n"),
      ...failures.map((f) => `Review could not complete: ${f}`),
    ]
      .filter(Boolean)
      .join("\n"),
    note: "Critique revision",
    outcome: "revised",
    reviewCostUsd,
    findingsList,
    failuresList: failures,
  };
}

export async function review(
  ctx: ExtensionContext,
  config: Config,
  state: State,
  evidence: string,
  signal?: AbortSignal,
): Promise<Transition> {
  const prompt = `Original request:\n${state.request}\n\nActual draft and evidence:\n${evidence}`;
  let reviewCostUsd = 0;
  const recordCost = (cost: number) => {
    if (Number.isFinite(cost) && cost > 0) reviewCostUsd += cost;
  };
  if (state.workflow === "cascade") {
    try {
      const answer = parseJson(
        await bounded(
          (s) =>
            chat(ctx, config.judge, `${judgePrompt}\n${prompt}`, s, recordCost),
          signal,
          config.timeoutMs,
        ),
      );
      const decision = answer.decision;
      const findings = answer.findings;
      if (
        (decision === "accept" &&
          (hasNoFindings(findings) || typeof findings === "string")) ||
        (decision === "escalate" &&
          typeof findings === "string" &&
          findings.trim().length > 0)
      ) {
        const trimmed = typeof findings === "string" ? findings.trim() : "";
        return advance(state, config, {
          decision,
          findings: trimmed,
          findingsList: trimmed ? [trimmed] : [],
          reviewCostUsd,
        });
      }
      throw new Error("invalid judge response");
    } catch (error) {
      if (signal?.aborted) throw error;
      logFailure(ctx, "judge review failed", error);
      return advance(state, config, {
        failures: [String(error)],
        reviewCostUsd,
      });
    }
  }
  const results = await Promise.all(
    config.critics
      .slice(0, state.reviewerLimit ?? config.critics.length)
      .map(async (ref) => {
        try {
          const answer = parseJson(
            await bounded(
              (s) =>
                chat(ctx, ref, `${criticPrompt}\n${prompt}`, s, recordCost),
              signal,
              config.timeoutMs,
            ),
          );
          const decision = answer.decision;
          const findings = answer.findings;
          if (
            decision !== undefined &&
            decision !== "accept" &&
            decision !== "revise"
          )
            throw new Error("invalid critic decision");
          if (decision === "accept") {
            if (hasNoFindings(findings))
              return { accepted: `${ref.provider}/${ref.id}: no issues found` };
            if (typeof findings !== "string")
              throw new Error("invalid findings");
            // Respect the accept decision but keep advisory notes so they
            // reach the author if another critic triggers a revision.
            return {
              accepted: `${ref.provider}/${ref.id}: accepted with notes: ${findings.trim()}`,
            };
          }
          if (typeof findings !== "string") throw new Error("invalid findings");
          if (decision === "revise") {
            if (isEmptyFinding(findings))
              throw new Error("revise decision missing findings");
            return { finding: `${ref.provider}/${ref.id}: ${findings.trim()}` };
          }
          if (isEmptyFinding(findings))
            return { accepted: `${ref.provider}/${ref.id}: no issues found` };
          return { finding: `${ref.provider}/${ref.id}: ${findings.trim()}` };
        } catch (error) {
          if (!signal?.aborted)
            logFailure(ctx, `critic ${ref.provider}/${ref.id} failed`, error);
          return { failure: `${ref.provider}/${ref.id}: ${String(error)}` };
        }
      }),
  );
  if (signal?.aborted) throw signal.reason;
  const findingsList = results
    .map((r) => ("finding" in r ? r.finding : undefined))
    .filter((v): v is string => Boolean(v));
  const acceptedList = results
    .map((r) => ("accepted" in r ? r.accepted : undefined))
    .filter((v): v is string => Boolean(v));
  const failures = results
    .map((r) => ("failure" in r ? r.failure : undefined))
    .filter((v): v is string => Boolean(v));
  return advance(state, config, {
    findings: [...findingsList, ...acceptedList].join("\n"),
    findingsList,
    failures,
    reviewCostUsd,
  });
}

/** Structured metadata rendered by the custom `fusion.revise` TUI card. */
export function reviseDetails(
  state: State,
  transition: Transition,
  reviewerCount: number,
  authorLabel?: string,
): ReviseDetails {
  return {
    workflow: state.workflow === "cascade" ? "cascade" : "critique",
    effort: state.effort,
    author: transition.author,
    authorLabel,
    reviewerCount,
    findings:
      transition.findingsList ??
      (transition.feedback ? [transition.feedback] : []),
    failures: transition.failuresList ?? [],
  };
}

/** Revision instructions sent to the author; TUI renders `ReviseDetails` via `renderReviseCard`. */
export function revisionMessage(state: State, transition: Transition): string {
  return `${revisePrompt}\n\nOriginal request:\n${state.request}\n\nFindings (verify independently):\n${transition.feedback ?? "none"}`;
}
