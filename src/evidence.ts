import {
  closeSync,
  constants,
  fstatSync,
  openSync,
  readSync,
  realpathSync,
} from "node:fs";
import {
  basename,
  extname,
  isAbsolute,
  relative,
  resolve,
  sep,
} from "node:path";
import type { Message, ToolCall } from "@earendil-works/pi-ai";
import type {
  ExtensionAPI,
  ExtensionContext,
  SessionEntry,
} from "@earendil-works/pi-coding-agent";
import { text } from "./model.ts";
import { FUSION_PROVIDER, type State } from "./types.ts";

const MAX_DRAFT = 24000;
const MAX_TOOL_RESULT = 4000;
const MAX_DIFF = 24000;
const MAX_STATUS = 8000;
const MAX_FILES = 10;
const MAX_FILE_BYTES = 16 * 1024;
const MAX_TOTAL_BYTES = 32 * 1024;

/** Always-sensitive dotfiles, credential dirs, and key/cert extensions for git defense-in-depth. */
const BASELINE_SENSITIVE_PATTERNS = [
  ".env",
  ".env.*",
  ".npmrc",
  ".pypirc",
  ".netrc",
  ".htpasswd",
  ".pgpass",
  ".ssh",
  ".aws",
  ".gnupg",
  ".kube",
  "id_rsa",
  "id_rsa.*",
  "id_ed25519",
  "id_ed25519.*",
  "id_ecdsa",
  "id_ecdsa.*",
  "id_dsa",
  "id_dsa.*",
  "*.key",
  "*.pem",
  "*.p12",
  "*.pfx",
  "*.jks",
  "*.keystore",
  "*.kdbx",
];
const BASELINE_SENSITIVE_PATHSPECS = BASELINE_SENSITIVE_PATTERNS.flatMap(
  (pattern) => [
    `:(exclude,glob,icase)**/${pattern}`,
    `:(exclude,glob,icase)**/${pattern}/**`,
  ],
);

/** Source-code file extensions that should not be hidden merely for words like `token` or `secret`. */
const SOURCE_EXTENSIONS = new Set([
  ".ts",
  ".tsx",
  ".mts",
  ".cts",
  ".js",
  ".jsx",
  ".mjs",
  ".cjs",
  ".py",
  ".pyi",
  ".go",
  ".rs",
  ".rb",
  ".java",
  ".kt",
  ".kts",
  ".swift",
  ".c",
  ".cc",
  ".cpp",
  ".cxx",
  ".h",
  ".hh",
  ".hpp",
  ".cs",
  ".php",
  ".scala",
  ".ex",
  ".exs",
  ".erl",
  ".hs",
  ".ml",
  ".clj",
  ".lua",
  ".r",
  ".dart",
  ".zig",
  ".nim",
  ".css",
  ".scss",
  ".sass",
  ".less",
  ".html",
  ".htm",
  ".svg",
  ".vue",
  ".svelte",
  ".astro",
  ".md",
  ".mdx",
  ".rst",
  ".sql",
  ".proto",
  ".graphql",
  ".gql",
  ".nix",
  ".tf",
  ".hcl",
]);

const ALWAYS_SENSITIVE_SEGMENT =
  /^(?:\.env(?:\..+)?|\.npmrc|\.pypirc|\.netrc|\.htpasswd|\.pgpass|\.ssh|\.aws|\.gnupg|\.kube|id_(?:rsa|ed25519|ecdsa|dsa)(?:\..+)?)$|\.(?:key|pem|p12|pfx|jks|keystore|kdbx)$/i;

const SENSITIVE_DATA_KEYWORD =
  /(?:secret|credential|private[-_.]?key|api[-_.]?key|token)/i;

/**
 * Source-file stems that name secret stores (`secrets.py`, `credentials.tf`,
 * `apiKey.js`). Narrower than SENSITIVE_DATA_KEYWORD so code *about* tokens
 * (`tokenizer.ts`, `token.ts`) is still reviewable.
 */
const SENSITIVE_SOURCE_STEM =
  /(?:^|[-_.])(?:secrets?|credentials?|creds|private[-_.]?keys?|api[-_.]?keys?|access[-_.]?keys?)(?:$|[-_.])|^(?:secrets?|credentials?|apiKeys?|privateKeys?|accessKeys?)$/i;

/** Redact likely credentials from tool-call arguments shown to reviewers. */
export function redactSecrets(value: string): string {
  return (
    value
      // URL userinfo: https://user:pass@host
      .replace(/\b([a-z][\w+.-]*:\/\/)[^\s/@:]+:[^\s/@]+@/gi, "$1[redacted]@")
      // URL query strings often carry keys/tokens.
      .replace(/(\b[a-z][\w+.-]*:\/\/[^\s?#'"]*)\?[^\s#'"]*/gi, "$1?[redacted]")
      // Authorization headers and bearer/basic credentials.
      .replace(
        /(authorization\s*[:=]\s*)(?:(?:bearer|basic|token)\s+)?[^\s'"]+/gi,
        "$1[redacted]",
      )
      .replace(/\b(bearer|basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi, "$1 [redacted]")
      // NAME=value / --name value / --name=value for secret-ish names.
      .replace(
        /(\b[\w.-]*(?:secret|token|passw(?:or)?d|pwd|api[-_]?key|access[-_]?key|private[-_]?key|credential|auth(?!or))[\w.-]*\s*[=:]\s*)("[^"]*"|'[^']*'|[^\s'"]+)/gi,
        "$1[redacted]",
      )
      .replace(
        /(--?[\w-]*(?:secret|token|passw(?:or)?d|api[-_]?key|access[-_]?key|private[-_]?key|credential|auth(?!or))[\w-]*\s+)("[^"]*"|'[^']*'|[^\s'"-][^\s'"]*)/gi,
        "$1[redacted]",
      )
      // Well-known token formats.
      .replace(
        /\b(?:sk-[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|xox[abposr]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{30,}|glpat-[A-Za-z0-9_-]{20,}|eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,})/g,
        "[redacted]",
      )
  );
}

// biome-ignore lint/suspicious/noControlCharactersInRegex: intentional check for binary/control bytes
const BINARY_CONTROL_CHARS = /[\x00-\x08\x0b\x0c\x0e-\x1f]/;

function boundedSection(value: string, limit: number): string {
  return value.length > limit
    ? `${value.slice(0, limit)}\n[truncated ${value.length - limit} characters]`
    : value;
}

export function isSensitivePath(path: string): boolean {
  const parts = path.split(/[\\/]/).filter(Boolean);
  if (parts.some((part) => ALWAYS_SENSITIVE_SEGMENT.test(part))) return true;
  const file = basename(path);
  const ext = extname(file).toLowerCase();
  if (SOURCE_EXTENSIONS.has(ext))
    return SENSITIVE_SOURCE_STEM.test(file.slice(0, -ext.length));
  return parts.some((part) => SENSITIVE_DATA_KEYWORD.test(part));
}

function safePath(cwd: string, path: string): string | undefined {
  if (!path || isAbsolute(path) || path.includes("\0")) return;
  const full = resolve(cwd, path);
  const rel = relative(cwd, full);
  if (!rel || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel))
    return;
  return full;
}

async function git(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  args: string[],
): Promise<string | undefined> {
  try {
    const result = await pi.exec("git", args, {
      cwd: ctx.cwd,
      signal: ctx.signal,
    });
    if (ctx.signal?.aborted) throw ctx.signal.reason;
    if (result.code !== undefined && result.code !== 0) return;
    return result.stdout;
  } catch (error) {
    if (ctx.signal?.aborted) throw error;
    return;
  }
}

function parsePorcelainStatus(raw: string): {
  lines: string[];
  sensitivePaths: string[];
  omittedCount: number;
} {
  if (!raw) return { lines: [], sensitivePaths: [], omittedCount: 0 };
  if (!raw.includes("\0")) {
    // Fallback for plain newline-delimited status output.
    const lines: string[] = [];
    const sensitivePaths = new Set<string>();
    let omittedCount = 0;
    for (const line of raw.split(/\r?\n/)) {
      if (!line) continue;
      const path = line.length > 3 ? line.slice(3) : "";
      if (path && isSensitivePath(path)) {
        sensitivePaths.add(path);
        omittedCount++;
      } else lines.push(line);
    }
    return { lines, sensitivePaths: [...sensitivePaths], omittedCount };
  }
  const tokens = raw.split("\0");
  const lines: string[] = [];
  const sensitivePaths = new Set<string>();
  let omittedCount = 0;
  for (let i = 0; i < tokens.length; i++) {
    const entry = tokens[i];
    if (!entry || entry.length < 4) continue;
    const xy = entry.slice(0, 2);
    const path = entry.slice(3);
    const isRenameOrCopy =
      xy[0] === "R" || xy[0] === "C" || xy[1] === "R" || xy[1] === "C";
    const origPath = isRenameOrCopy ? tokens[++i] : undefined;
    if (isSensitivePath(path) || (origPath && isSensitivePath(origPath))) {
      sensitivePaths.add(path);
      if (origPath) sensitivePaths.add(origPath);
      omittedCount++;
    } else {
      lines.push(origPath ? `${xy} ${origPath} -> ${path}` : `${xy} ${path}`);
    }
  }
  return { lines, sensitivePaths: [...sensitivePaths], omittedCount };
}

/** Read only small, regular, non-ignored new files; an opt-in is still needed for privacy. */
export async function untrackedEvidence(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
): Promise<string> {
  const listed = await git(pi, ctx, [
    "ls-files",
    "--others",
    "--exclude-standard",
    "-z",
  ]);
  if (listed === undefined) return "[untracked file listing unavailable]";
  const paths = listed.split("\0").filter(Boolean);
  const notes: string[] = [];
  let included = 0;
  let used = 0;
  let omitted = 0;
  let root: string;
  try {
    root = realpathSync(ctx.cwd);
  } catch {
    return "[untracked file listing unavailable]";
  }
  for (const path of paths) {
    if (ctx.signal?.aborted) throw ctx.signal.reason;
    if (included >= MAX_FILES || used >= MAX_TOTAL_BYTES) {
      omitted++;
      continue;
    }
    const full = safePath(ctx.cwd, path);
    if (!full || isSensitivePath(path)) {
      omitted++;
      continue;
    }
    let fd: number | undefined;
    try {
      // O_NOFOLLOW rejects symlinks; O_NONBLOCK avoids hanging if a file changes to a pipe.
      fd = openSync(
        full,
        constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
      );
      const stat = fstatSync(fd);
      const actual = realpathSync(full);
      if (
        !stat.isFile() ||
        stat.size > MAX_FILE_BYTES ||
        (actual !== root && !actual.startsWith(`${root}${sep}`))
      ) {
        omitted++;
        continue;
      }
      const buffer = Buffer.alloc(stat.size + 1);
      let size = 0;
      while (size < buffer.length) {
        const n = readSync(fd, buffer, size, buffer.length - size, null);
        if (!n) break;
        size += n;
      }
      if (size > MAX_FILE_BYTES || used + size > MAX_TOTAL_BYTES) {
        omitted++;
        continue;
      }
      const content = new TextDecoder("utf-8", { fatal: true }).decode(
        buffer.subarray(0, size),
      );
      if (BINARY_CONTROL_CHARS.test(content)) {
        omitted++;
        continue;
      }
      notes.push(`File ${JSON.stringify(path)}:\n${content}`);
      included++;
      used += size;
    } catch {
      omitted++;
    } finally {
      if (fd !== undefined) closeSync(fd);
    }
  }
  if (omitted)
    notes.push(
      `[${omitted} untracked file(s) omitted: limit, sensitive name, non-text, unsafe or unreadable]`,
    );
  return notes.join("\n\n") || "[no eligible untracked text files]";
}

function summarizeToolCall(call: ToolCall): string {
  const args =
    call.arguments && typeof call.arguments === "object"
      ? (call.arguments as Record<string, unknown>)
      : undefined;
  let detail = "";
  for (const key of [
    "path",
    "file_path",
    "command",
    "pattern",
    "query",
    "url",
    "glob",
  ]) {
    const val = args?.[key];
    if (typeof val === "string" && val.trim()) {
      if ((key === "path" || key === "file_path") && isSensitivePath(val)) {
        detail = "[sensitive path]";
      } else {
        const compact = redactSecrets(val.replace(/\s+/g, " ").trim());
        detail = compact.length > 120 ? `${compact.slice(0, 119)}…` : compact;
      }
      break;
    }
  }
  return detail
    ? `[toolCall ${call.name}: ${detail}]`
    : `[toolCall ${call.name}]`;
}

function formatMessageForEvidence(message: Message): string {
  if (message.role === "toolResult") {
    const body = boundedSection(text(message), MAX_TOOL_RESULT);
    return `toolResult (${message.toolName}${message.isError ? ", error" : ""}): ${body}`;
  }
  const parts: string[] = [];
  const body = text(message);
  if (body) parts.push(body);
  if (Array.isArray(message.content)) {
    for (const part of message.content) {
      if (part.type === "toolCall") parts.push(summarizeToolCall(part));
    }
  }
  return `assistant: ${parts.join("\n")}`;
}

function sliceTaskEntries(
  branch: readonly SessionEntry[],
  task: number,
): { entries: SessionEntry[]; compacted: boolean } {
  const start = branch.findLastIndex(
    (e) =>
      e.type === "message" &&
      e.message.role === "user" &&
      e.message.timestamp === task,
  );
  if (start >= 0) return { entries: branch.slice(start + 1), compacted: false };
  const lastCompaction = branch.findLastIndex((e) => e.type === "compaction");
  const lastRoute = branch.findLastIndex(
    (e) =>
      e.type === "custom" &&
      e.customType === "pi.virtual-model-state" &&
      (e.data as { provider?: string; state?: { task?: number } })?.provider ===
        FUSION_PROVIDER &&
      (e.data as { state?: { task?: number } })?.state?.task === task,
  );
  // Do not fall back to the latest user message: a steering or queued message
  // sent mid-task would cut off the earlier part of this task's draft.
  const fallbackStart = Math.max(lastCompaction, lastRoute);
  return {
    entries:
      fallbackStart >= 0 ? branch.slice(fallbackStart + 1) : branch.slice(-20),
    // Only note compaction when it actually removed part of this task.
    compacted: lastCompaction > lastRoute,
  };
}

export async function evidence(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  state: State,
  includeUntracked = false,
): Promise<string> {
  const branch = ctx.sessionManager.getBranch();
  const { entries: taskEntries, compacted } = sliceTaskEntries(
    branch,
    state.task,
  );
  const draftLines = taskEntries
    .filter((e) => e.type === "message")
    .map((e) => e.message)
    .filter((m) => m.role === "assistant" || m.role === "toolResult")
    .map(formatMessageForEvidence);
  if (compacted)
    draftLines.unshift(
      "[earlier messages were compacted; showing messages since compaction]",
    );
  const draft = draftLines.join("\n");

  const rawStatus = await git(pi, ctx, [
    "status",
    "--porcelain=v1",
    "-z",
    "--",
    ".",
  ]);
  const parsedStatus =
    rawStatus === undefined ? undefined : parsePorcelainStatus(rawStatus);
  const diffExcludes = [
    ...BASELINE_SENSITIVE_PATHSPECS,
    ...(parsedStatus?.sensitivePaths.map(
      (path) => `:(top,exclude,literal)${path}`,
    ) ?? []),
  ];
  const [unstaged, staged] = await Promise.all([
    git(pi, ctx, [
      "diff",
      "--no-ext-diff",
      "--no-textconv",
      "--",
      ".",
      ...diffExcludes,
    ]),
    git(pi, ctx, [
      "diff",
      "--cached",
      "--no-ext-diff",
      "--no-textconv",
      "--",
      ".",
      ...diffExcludes,
    ]),
  ]);
  const statusText =
    parsedStatus === undefined
      ? "[unavailable]"
      : boundedSection(
          [
            ...parsedStatus.lines,
            ...(parsedStatus.omittedCount
              ? [
                  `[${parsedStatus.omittedCount} sensitive path(s) omitted from Git status and diffs]`,
                ]
              : []),
          ].join("\n"),
          MAX_STATUS,
        );
  const untracked = includeUntracked
    ? await untrackedEvidence(pi, ctx)
    : "[untracked contents disabled; paths only in status]";
  const boundedDraft =
    draft.length > MAX_DRAFT
      ? `[truncated ${draft.length - MAX_DRAFT} leading characters]\n${draft.slice(-MAX_DRAFT)}`
      : draft;
  return `Draft and tool/check results:\n${boundedDraft}\n\nGit status:\n${statusText}\nUnstaged Git diff:\n${unstaged === undefined ? "[unavailable]" : boundedSection(unstaged, MAX_DIFF)}\nStaged Git diff:\n${staged === undefined ? "[unavailable]" : boundedSection(staged, MAX_DIFF)}\nUntracked files:\n${untracked}`;
}
