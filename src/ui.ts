import { stripVTControlCharacters } from "node:util";
import type {
  ExtensionContext,
  MessageRenderer,
  MessageRenderOptions,
  Theme,
  ThemeBg,
  ThemeColor,
} from "@earendil-works/pi-coding-agent";
import type { Component } from "@earendil-works/pi-tui";
import type { Config, Ref, ReviseDetails } from "./types.ts";

export type ThemeLike = {
  fg(color: ThemeColor, text: string): string;
  bg(color: ThemeBg, text: string): string;
  bold(text: string): string;
};

const plainTheme: ThemeLike = {
  fg: (_color, value) => value,
  bg: (_color, value) => value,
  bold: (value) => value,
};

function resolveTheme(ui?: { theme?: ThemeLike }): ThemeLike {
  return ui?.theme && typeof ui.theme.fg === "function" ? ui.theme : plainTheme;
}

/** Prefer concise model IDs; qualify with provider only when distinct providers share an ID. */
type ModelNames = {
  find?: (provider: string, id: string) => { name?: string } | undefined;
};

/** Human-readable model name from the registry, falling back to the raw ID. */
export function modelName(ref: Ref, registry?: ModelNames): string {
  return registry?.find?.(ref.provider, ref.id)?.name || ref.id;
}

export function modelLabel(
  ref: Ref,
  config?: Config,
  registry?: ModelNames,
): string {
  const name = modelName(ref, registry);
  if (!config) return name;
  const all = [
    config.router,
    config.fast,
    config.strong,
    config.judge,
    ...config.critics,
  ];
  const providers = new Set(
    all.filter((entry) => entry.id === ref.id).map((entry) => entry.provider),
  );
  if (providers.size <= 1) return name;
  return name === ref.id
    ? `${ref.provider}/${ref.id}`
    : `${name} (${ref.provider})`;
}

export type StatusInput =
  | { kind: "ready" }
  | { kind: "drafting"; model: string }
  | {
      kind: "reviewing";
      workflow: "cascade" | "critique";
      target: string;
    }
  | { kind: "revising"; model: string }
  | { kind: "completed"; model: string }
  | { kind: "accepted"; model: string }
  | { kind: "revised"; model: string }
  | { kind: "warning"; summary: string; detail?: string }
  | { kind: "cancelled" };

export function renderStatus(
  ui: { theme?: ThemeLike } | undefined,
  input: StatusInput,
): string {
  const t = resolveTheme(ui);
  const sep = t.fg("dim", " · ");
  switch (input.kind) {
    case "ready":
      return `${t.fg("dim", "◆")} ${t.fg("muted", "Fusion")}`;
    case "drafting":
      return `${t.fg("accent", "●")} ${t.fg("dim", "Drafting with")} ${t.fg("text", input.model)}`;
    case "reviewing":
      return `${t.fg("accent", "●")} ${t.fg("dim", "Reviewing draft with")} ${t.fg("text", input.target)}`;
    case "revising":
      return `${t.fg("accent", "●")} ${t.fg("dim", "Revising with")} ${t.fg("text", input.model)}`;
    case "completed":
      return `${t.fg("success", "✓")} ${t.fg("dim", `Completed with ${input.model}`)}`;
    case "accepted":
      return `${t.fg("success", "✓")} ${t.fg("dim", `Review passed · Draft by ${input.model}`)}`;
    case "revised":
      return `${t.fg("success", "✓")} ${t.fg("dim", `Revised with ${input.model} after review`)}`;
    case "warning":
      return input.detail
        ? `${t.fg("warning", "⚠")} ${t.fg("warning", input.summary)}${sep}${t.fg("dim", input.detail)}`
        : `${t.fg("warning", "⚠")} ${t.fg("warning", input.summary)}`;
    case "cancelled":
      return `${t.fg("warning", "⚠")} ${t.fg("dim", "Cancelled · Review skipped")}`;
  }
}

function visibleLength(value: string): number {
  return [...stripVTControlCharacters(value)].length;
}

function truncateAnsi(line: string, width: number): string {
  if (width <= 0 || visibleLength(line) <= width) return line;
  let visible = 0;
  let out = "";
  let i = 0;
  let hasAnsi = false;
  const max = Math.max(1, width - 1);
  while (i < line.length && visible < max) {
    if (line[i] === "\u001b" && line[i + 1] === "[") {
      let end = i + 2;
      while (end < line.length) {
        const code = line.charCodeAt(end);
        if (code >= 0x40 && code <= 0x7e) break;
        end++;
      }
      if (end < line.length) {
        out += line.slice(i, end + 1);
        hasAnsi = true;
        i = end + 1;
        continue;
      }
    }
    const cp = line.codePointAt(i) ?? 0;
    const step = cp > 0xffff ? 2 : 1;
    out += line.slice(i, i + step);
    visible++;
    i += step;
  }
  return hasAnsi ? `${out}\u001b[0m…` : `${out}…`;
}

/** Update or clear the 1-line Fusion bar right above the input editor (flush-left, no Text padding). */
export function setFusionBar(
  ctx: Pick<ExtensionContext, "ui">,
  line: string | undefined,
): void {
  const ui = ctx.ui as {
    setWidget?: ExtensionContext["ui"]["setWidget"];
    setStatus?: ExtensionContext["ui"]["setStatus"];
  };
  if (typeof ui.setWidget === "function") {
    ui.setWidget(
      "fusion",
      line
        ? () => ({
            invalidate() {},
            render(width: number) {
              return [truncateAnsi(line, width)];
            },
          })
        : undefined,
      { placement: "aboveEditor" },
    );
    return;
  }
  ui.setStatus?.("fusion", line);
}

export function workingLabel(
  stage:
    | { kind: "routing" }
    | { kind: "drafting"; model: string }
    | { kind: "reviewing"; target: string }
    | { kind: "revising"; model: string },
): string {
  switch (stage.kind) {
    case "routing":
      return `Choosing workflow`;
    case "drafting":
      return `Drafting with ${stage.model}`;
    case "reviewing":
      return `Reviewing draft with ${stage.target}`;
    case "revising":
      return `Revising with ${stage.model}`;
  }
}

function wrapPlain(text: string, width: number): string[] {
  const limit = Math.max(12, width);
  const out: string[] = [];
  for (const rawLine of text.split(/\r?\n/)) {
    const trimmed = rawLine.trimEnd();
    if (!trimmed) {
      out.push("");
      continue;
    }
    let remaining = trimmed;
    while (remaining.length > limit) {
      let cut = remaining.lastIndexOf(" ", limit);
      if (cut < Math.floor(limit / 3)) cut = limit;
      out.push(remaining.slice(0, cut).trimEnd());
      remaining = remaining.slice(cut).trimStart();
    }
    if (remaining) out.push(remaining);
  }
  return out;
}

function clip(text: string, max: number): string {
  const clean = text.replace(/\s+/g, " ").trim();
  const chars = [...clean];
  if (chars.length <= max) return clean;
  return `${chars.slice(0, Math.max(1, max - 1)).join("")}…`;
}

function padBg(line: string, width: number, theme: ThemeLike): string {
  const pad = Math.max(0, width - visibleLength(line));
  return theme.bg("customMessageBg", line + " ".repeat(pad));
}

/** Custom TUI card for `fusion.revise` messages; zero runtime dependency on pi-tui. */
export function renderReviseCard(
  message: Parameters<MessageRenderer>[0],
  options: MessageRenderOptions,
  theme: Theme,
): Component | undefined {
  const details = message.details as Partial<ReviseDetails> | undefined;
  if (!details?.workflow || !details.author) return undefined;
  const padX = Math.max(0, options.outputPad ?? 1);
  const findings = Array.isArray(details.findings) ? details.findings : [];
  const failures = Array.isArray(details.failures) ? details.failures : [];
  const author = details.authorLabel || details.author.id;
  const count = details.reviewerCount ?? findings.length;
  const title =
    details.workflow === "cascade"
      ? `Review requested changes · Revising with ${author}`
      : `${count} ${count === 1 ? "reviewer" : "reviewers"} left feedback · Revising with ${author}`;
  return {
    invalidate() {},
    render(width: number): readonly string[] {
      const innerWidth = Math.max(20, width - padX * 2);
      const indent = " ".repeat(padX);
      const lines: string[] = [];
      const clippedTitle = clip(title, Math.max(4, innerWidth - 16));
      const header = `${theme.fg("customMessageLabel", theme.bold("Fusion review"))} ${theme.fg("dim", "·")} ${theme.fg("customMessageText", clippedTitle)}`;
      lines.push(header);
      if (!options.expanded) {
        const first = findings[0] ?? failures[0] ?? "See feedback";
        const hint = options.keyHint("app.tools.expand", "to expand");
        const hintSegment = `(${hint})`;
        const previewBudget = Math.max(
          8,
          innerWidth - visibleLength(hintSegment) - 1,
        );
        const preview = clip(first, previewBudget);
        lines.push(
          `${theme.fg("customMessageText", preview)} ${theme.fg("dim", hintSegment)}`,
        );
      } else {
        for (const item of findings) {
          for (const [index, wrapped] of wrapPlain(
            item,
            innerWidth - 2,
          ).entries()) {
            const prefix = index === 0 ? "• " : "  ";
            lines.push(theme.fg("customMessageText", `${prefix}${wrapped}`));
          }
        }
        for (const failure of failures) {
          for (const [index, wrapped] of wrapPlain(
            failure,
            innerWidth - 2,
          ).entries()) {
            const prefix = index === 0 ? "⚠ " : "  ";
            lines.push(theme.fg("warning", `${prefix}${wrapped}`));
          }
        }
        const hint = options.keyHint("app.tools.expand", "to collapse");
        lines.push(theme.fg("dim", `(${hint})`));
      }
      const blank = padBg("", width, theme);
      return [
        blank,
        ...lines.map((line) => padBg(`${indent}${line}`, width, theme)),
        blank,
      ];
    },
  };
}
