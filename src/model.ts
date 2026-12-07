import type { Api, Message, Model } from "@earendil-works/pi-ai";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { Ref } from "./types.ts";

export class FusionTimeoutError extends Error {
  constructor(message = "Fusion model timeout") {
    super(message);
    this.name = "FusionTimeoutError";
  }
}

export function text(message: Message): string {
  const content = message.content;
  return typeof content === "string"
    ? content
    : content
        .filter((part) => part.type === "text")
        .map((part) => part.text)
        .join("\n");
}

export function lastUser(messages: readonly Message[]): Message | undefined {
  return messages.findLast((m) => m.role === "user");
}

export function physical(ctx: ExtensionContext, ref: Ref): Model<Api> {
  const model = ctx.modelRegistry
    .getAvailable()
    .find(
      (m) =>
        m.provider === ref.provider &&
        m.id === ref.id &&
        m.api !== "pi-virtual",
    );
  if (!model)
    throw new Error(
      `Physical chat model ${ref.provider}/${ref.id} is unavailable`,
    );
  return model;
}

function tryParseObject(
  candidate: string,
): Record<string, unknown> | undefined {
  try {
    const parsed: unknown = JSON.parse(candidate);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed))
      return parsed as Record<string, unknown>;
  } catch {
    // Fall through to alternative extraction strategies.
  }
  return undefined;
}

/** Extract the first balanced JSON object from surrounding prose, respecting string literals. */
/** Balanced `{...}` span starting at `start`, or undefined if unbalanced. */
function balancedObjectAt(input: string, start: number): string | undefined {
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < input.length; i++) {
    const ch = input[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === "{") depth++;
    else if (ch === "}") {
      depth--;
      if (depth === 0) return input.slice(start, i + 1);
    }
  }
  return undefined;
}

export function parseJson(output: string): Record<string, unknown> {
  const trimmed = output.trim();
  const direct = tryParseObject(trimmed);
  if (direct) return direct;
  for (const match of trimmed.matchAll(/```(?:json)?\s*([\s\S]*?)```/gi)) {
    const fenced = tryParseObject((match[1] ?? "").trim());
    if (fenced) return fenced;
  }
  // Try each `{` so prose like "I checked the {config} handling" before the
  // real JSON object does not stop the search.
  for (
    let start = trimmed.indexOf("{");
    start >= 0;
    start = trimmed.indexOf("{", start + 1)
  ) {
    const candidate = balancedObjectAt(trimmed, start);
    const parsed = candidate ? tryParseObject(candidate) : undefined;
    if (parsed) return parsed;
  }
  throw new Error("Invalid JSON response");
}

/** Log underlying error details to stderr outside interactive TUI mode (where raw stderr corrupts rendering). */
export function logFailure(
  ctx: Pick<ExtensionContext, "mode">,
  scope: string,
  error: unknown,
): void {
  if (ctx.mode && ctx.mode !== "tui")
    console.error(`[pi-fusion] ${scope}:`, error);
}

export function timeoutSignal(
  parent: AbortSignal | undefined,
  ms: number,
): { signal: AbortSignal; dispose: () => void } {
  const controller = new AbortController();
  const abort = (reason: unknown) => {
    if (!controller.signal.aborted) controller.abort(reason);
  };
  if (parent?.aborted) {
    abort(parent.reason);
    return { signal: controller.signal, dispose: () => {} };
  }
  const onParentAbort = () => abort(parent?.reason);
  parent?.addEventListener("abort", onParentAbort, { once: true });
  const timer = setTimeout(() => abort(new FusionTimeoutError()), ms);
  timer.unref?.();
  return {
    signal: controller.signal,
    dispose: () => {
      clearTimeout(timer);
      parent?.removeEventListener("abort", onParentAbort);
    },
  };
}

export async function bounded<T>(
  run: (signal: AbortSignal) => Promise<T>,
  parent: AbortSignal | undefined,
  ms: number,
): Promise<T> {
  const { signal, dispose } = timeoutSignal(parent, ms);
  try {
    if (signal.aborted) throw signal.reason;
    return await Promise.race([
      run(signal),
      new Promise<never>((_, reject) =>
        signal.addEventListener("abort", () => reject(signal.reason), {
          once: true,
        }),
      ),
    ]);
  } finally {
    dispose();
  }
}

export async function chat(
  ctx: ExtensionContext,
  ref: Ref,
  prompt: string,
  signal: AbortSignal,
  recordCost?: (cost: number) => void,
): Promise<string> {
  const result = await ctx.modelRegistry
    .streamSimple(
      physical(ctx, ref),
      { messages: [{ role: "user", content: prompt, timestamp: Date.now() }] },
      { signal },
    )
    .result();
  recordCost?.(result.usage?.cost?.total ?? 0);
  if (result.stopReason !== "stop")
    throw new Error(
      result.errorMessage ?? `Model stopped: ${result.stopReason}`,
    );
  return text(result);
}
