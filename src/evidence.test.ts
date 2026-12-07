import { strict as assert } from "node:assert";
import { execFileSync, spawnSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import type {
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import {
  evidence,
  isSensitivePath,
  redactSecrets,
  untrackedEvidence,
} from "./evidence.ts";
import { review } from "./fusion.ts";
import {
  createMockChatContext,
  draftState,
  mockConfig,
} from "./test-helpers.ts";

function fixture(t: TestContext) {
  const cwd = mkdtempSync(join(tmpdir(), "fusion-evidence-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  execFileSync("git", ["init", "-q"], { cwd });
  const commands: string[][] = [];
  const pi = {
    exec: async (command: string, args: string[]) => {
      commands.push(args);
      const result = spawnSync(command, args, { cwd, encoding: "utf8" });
      return {
        code: result.status ?? 1,
        stdout: result.stdout ?? "",
        stderr: result.stderr ?? "",
        killed: false,
      };
    },
  } as unknown as ExtensionAPI;
  const ctx = {
    cwd,
    signal: undefined,
    sessionManager: {
      getBranch: () => [
        { type: "message", message: { role: "user", timestamp: 101 } },
        {
          type: "message",
          message: {
            role: "assistant",
            content: "draft",
            usage: { cost: { total: 0 } },
          },
        },
      ],
    },
  } as unknown as ExtensionContext;
  const state = draftState("critique", { request: "test" });
  return { cwd, pi, ctx, state, commands };
}

test("review evidence includes staged and unstaged diffs, while new contents require opt-in", async (t) => {
  const { cwd, pi, ctx, state, commands } = fixture(t);
  writeFileSync(join(cwd, "tracked.txt"), "original\n");
  execFileSync("git", ["add", "tracked.txt"], { cwd });
  execFileSync(
    "git",
    [
      "-c",
      "user.name=test",
      "-c",
      "user.email=test@example.org",
      "commit",
      "-qm",
      "init",
    ],
    { cwd },
  );
  writeFileSync(join(cwd, "tracked.txt"), "staged\n");
  execFileSync("git", ["add", "tracked.txt"], { cwd });
  writeFileSync(join(cwd, "tracked.txt"), "unstaged\n");
  writeFileSync(join(cwd, "new file\nname.txt"), "NEW FILE MARKER");
  writeFileSync(join(cwd, ".gitignore"), "ignored.txt\n");
  writeFileSync(join(cwd, "ignored.txt"), "SHOULD NOT LEAK");
  const defaultEvidence = await evidence(pi, ctx, state);
  assert.match(defaultEvidence, /\+staged/);
  assert.match(defaultEvidence, /\+unstaged/);
  assert.match(defaultEvidence, /draft/);
  assert.doesNotMatch(defaultEvidence, /NEW FILE MARKER|SHOULD NOT LEAK/);
  assert.equal(commands.length, 3);
  const optedIn = await evidence(pi, ctx, state, true);
  assert.match(optedIn, /NEW FILE MARKER/);
  assert.match(optedIn, /new file\\nname.txt/);
  assert.doesNotMatch(optedIn, /SHOULD NOT LEAK/);
  assert.equal(commands.length, 7);
});

test("judge and parallel critics receive the same bounded evidence", async (t) => {
  const { cwd, pi, ctx, state } = fixture(t);
  writeFileSync(join(cwd, "test.txt"), "NEW TEST");
  const proof = await evidence(pi, ctx, state, true);
  const mock = createMockChatContext({
    judge: '{"decision":"accept","findings":""}',
    c1: '{"findings":"none"}',
    c2: '{"findings":"none"}',
  });
  await review(
    mock.ctx,
    mockConfig,
    { ...state, author: mockConfig.judge, workflow: "cascade" },
    proof,
  );
  await review(
    mock.ctx,
    mockConfig,
    { ...state, author: mockConfig.judge, workflow: "critique" },
    proof,
  );
  assert.deepEqual(
    mock.calls.map((call) => call.id),
    ["judge", "c1", "c2"],
  );
  for (const call of mock.calls) assert.match(call.prompt, /NEW TEST/);
});

test("new-file evidence rejects sensitive names, symlinks, binaries, oversized and unsafe paths", async (t) => {
  const { cwd, pi, ctx } = fixture(t);
  const outside = join(tmpdir(), `fusion-outside-${Date.now()}`);
  writeFileSync(outside, "SECRET OUTSIDE");
  t.after(() => rmSync(outside, { force: true }));
  writeFileSync(join(cwd, ".env.local"), "SECRET ENV");
  writeFileSync(join(cwd, "private-key.pem"), "SECRET KEY");
  writeFileSync(join(cwd, "binary.bin"), Buffer.from([0, 1, 2]));
  writeFileSync(join(cwd, "oversize.txt"), "L".repeat(16 * 1024 + 1));
  symlinkSync(outside, join(cwd, "link.txt"));
  mkdirSync(join(cwd, "nested"));
  writeFileSync(join(cwd, "nested", "okay.txt"), "SAFE CONTENT");
  const result = await untrackedEvidence(pi, ctx);
  assert.match(result, /SAFE CONTENT/);
  assert.doesNotMatch(
    result,
    /SECRET ENV|SECRET KEY|SECRET OUTSIDE|LLLLLLLLLL/,
  );
  assert.match(result, /omitted/);
  const bad = {
    exec: async () => ({
      code: 0,
      stdout: `../${outside.split("/").at(-1)}\0nested/okay.txt\0`,
      stderr: "",
      killed: false,
    }),
  } as unknown as ExtensionAPI;
  const guarded = await untrackedEvidence(bad, ctx);
  assert.match(guarded, /SAFE CONTENT/);
  assert.doesNotMatch(guarded, /SECRET OUTSIDE/);
});

test("caps new-file count and bytes, reports Git failures and truncates diffs", async (t) => {
  const { cwd, pi, ctx, state } = fixture(t);
  for (let n = 0; n < 12; n++)
    writeFileSync(
      join(cwd, `file-${String(n).padStart(2, "0")}.txt`),
      "x".repeat(3000),
    );
  const capped = await untrackedEvidence(pi, ctx);
  assert.match(capped, /file-00/);
  assert.doesNotMatch(capped, /File "file-11/);
  assert.match(capped, /omitted/);
  const bytesDir = join(cwd, "bytes");
  mkdirSync(bytesDir);
  for (let n = 0; n < 4; n++)
    writeFileSync(join(bytesDir, `${n}.txt`), "b".repeat(12000));
  const byteCapped = await untrackedEvidence(pi, ctx);
  assert.match(byteCapped, /File "bytes\/0.txt/);
  assert.doesNotMatch(byteCapped, /File "bytes\/3.txt/);
  const failed = {
    exec: async () => ({
      code: 128,
      stdout: "",
      stderr: "not a git repo",
      killed: false,
    }),
  } as unknown as ExtensionAPI;
  const unavailable = await evidence(failed, ctx, state, true);
  assert.match(unavailable, /\[unavailable\]/);
  assert.match(unavailable, /untracked file listing unavailable/);
  const giant = {
    exec: async () => ({
      code: 0,
      stdout: "+".repeat(50000),
      stderr: "",
      killed: false,
    }),
  } as unknown as ExtensionAPI;
  const bounded = await evidence(giant, ctx, state);
  assert.match(bounded, /\[truncated/);
  assert.ok(bounded.length < 60000);
  const controller = new AbortController();
  controller.abort(new Error("cancelled"));
  await assert.rejects(
    evidence(giant, { ...ctx, signal: controller.signal }, state),
    /cancelled/,
  );
});

test("tightened sensitive-path filter preserves normal source files and notes omitted paths", async (t) => {
  assert.equal(isSensitivePath("src/tokenizer.ts"), false);
  assert.equal(isSensitivePath("src/tokens.css"), false);
  assert.equal(isSensitivePath("src/auth/token-parser.go"), false);
  assert.equal(isSensitivePath("src/secrets/manager.ts"), false);
  assert.equal(isSensitivePath("src/foo.keyboard.ts"), false);
  assert.equal(isSensitivePath(".env"), true);
  assert.equal(isSensitivePath("config/.env.prod"), true);
  assert.equal(isSensitivePath("secrets/db.txt"), true);
  assert.equal(isSensitivePath("credentials.json"), true);
  assert.equal(isSensitivePath("api-key.yaml"), true);
  assert.equal(isSensitivePath("tls.key"), true);
  assert.equal(isSensitivePath(".ssh/config"), true);
  // Source files named after secret stores stay hidden despite the extension.
  assert.equal(isSensitivePath("config/secrets.py"), true);
  assert.equal(isSensitivePath("terraform/secrets.tf"), true);
  assert.equal(isSensitivePath("src/apiKey.js"), true);
  assert.equal(isSensitivePath("src/api_key.ts"), true);
  assert.equal(isSensitivePath("deploy/prod-credentials.hcl"), true);
  assert.equal(isSensitivePath("src/secretary.ts"), false);
  assert.equal(isSensitivePath("src/auth/token.ts"), false);

  const { cwd, pi, ctx, state } = fixture(t);
  mkdirSync(join(cwd, "src"));
  writeFileSync(join(cwd, "src", "tokenizer.ts"), "export const a = 1;\n");
  writeFileSync(join(cwd, "credentials.json"), '{"key":"old"}\n');
  execFileSync("git", ["add", "."], { cwd });
  execFileSync(
    "git",
    [
      "-c",
      "user.name=test",
      "-c",
      "user.email=test@example.org",
      "commit",
      "-qm",
      "init",
    ],
    { cwd },
  );
  writeFileSync(join(cwd, "src", "tokenizer.ts"), "export const a = 2;\n");
  writeFileSync(join(cwd, "credentials.json"), '{"key":"SECRET-CRED"}\n');
  const proof = await evidence(pi, ctx, state);
  assert.match(proof, /tokenizer\.ts/);
  assert.match(proof, /\+export const a = 2;/);
  assert.doesNotMatch(proof, /SECRET-CRED/);
  assert.match(
    proof,
    /1 sensitive path\(s\) omitted from Git status and diffs/,
  );
});

test("evidence caps individual tool outputs, summarizes tool calls, and handles post-compaction history", async (t) => {
  const { pi, ctx, state } = fixture(t);
  const compactedCtx = {
    ...ctx,
    sessionManager: {
      getBranch: () => [
        {
          type: "message",
          message: { role: "assistant", content: "OLD PRE-COMPACTION TEXT" },
        },
        { type: "compaction", summary: "older history" },
        {
          type: "message",
          message: {
            role: "assistant",
            content: [
              { type: "text", text: "Checking parser" },
              {
                type: "toolCall",
                id: "tc1",
                name: "edit",
                arguments: { path: "src/parser.ts" },
              },
              {
                type: "toolCall",
                id: "tc2",
                name: "read",
                arguments: { path: ".env.local" },
              },
            ],
          },
        },
        {
          type: "message",
          message: {
            role: "toolResult",
            toolName: "bash",
            isError: false,
            content: [{ type: "text", text: "X".repeat(6000) }],
          },
        },
        {
          type: "message",
          message: { role: "assistant", content: "Final summary preserved" },
        },
      ],
    },
  } as unknown as ExtensionContext;
  const proof = await evidence(pi, compactedCtx, state);
  assert.doesNotMatch(proof, /OLD PRE-COMPACTION TEXT/);
  assert.match(proof, /earlier messages were compacted/);
  assert.match(proof, /\[toolCall edit: src\/parser\.ts\]/);
  assert.match(proof, /\[toolCall read: \[sensitive path\]\]/);
  assert.doesNotMatch(proof, /\.env\.local/);
  assert.match(proof, /\[truncated 2000 characters\]/);
  assert.match(proof, /Final summary preserved/);
});

test("evidence fallback keeps the whole task across steering messages and ignores pre-task compaction", async (t) => {
  const { pi, ctx, state } = fixture(t);
  const steeredCtx = {
    ...ctx,
    sessionManager: {
      getBranch: () => [
        { type: "compaction", summary: "older history" },
        {
          type: "custom",
          customType: "pi.virtual-model-state",
          data: { provider: "fusion", state: { task: state.task } },
        },
        {
          type: "message",
          message: { role: "assistant", content: "EARLY DRAFT WORK" },
        },
        {
          type: "message",
          message: { role: "user", content: "also handle CRLF", timestamp: -1 },
        },
        {
          type: "message",
          message: { role: "assistant", content: "LATE DRAFT WORK" },
        },
      ],
    },
  } as unknown as ExtensionContext;
  const proof = await evidence(pi, steeredCtx, state);
  assert.match(proof, /EARLY DRAFT WORK/);
  assert.match(proof, /LATE DRAFT WORK/);
  assert.doesNotMatch(proof, /earlier messages were compacted/);
});

test("tool-call arguments shown to reviewers have credentials redacted", () => {
  const cases: Array<[string, RegExp]> = [
    [
      'curl -H "Authorization: Bearer ghp_abcdefghijklmnopqrstuv123456" https://api.github.com/user',
      /ghp_|Bearer ghp/,
    ],
    ["export OPENAI_API_KEY=sk-proj-abcdefghijklmnop1234", /sk-proj/],
    [
      "curl 'https://api.x.com/v1?key=AIzaSyAbcdefghijklmnopqrstuvwxyz12345'",
      /AIza|key=/,
    ],
    ["git clone https://bob:hunter2@github.com/x/y.git", /hunter2/],
    ["mysql -u root --password hunter2 db", /hunter2/],
    ["DB_PASSWORD='p@ss w' node app.js", /p@ss/],
    ["echo AKIAABCDEFGHIJKLMNOP", /AKIA/],
  ];
  for (const [input, secret] of cases) {
    const out = redactSecrets(input);
    assert.doesNotMatch(out, secret, out);
    assert.match(out, /\[redacted\]/);
  }
  for (const benign of [
    "npm test -- --grep parser",
    "rg -n tokenizer src",
    'git commit --author "Ada <ada@example.org>" -m fix',
  ])
    assert.equal(redactSecrets(benign), benign);
});
