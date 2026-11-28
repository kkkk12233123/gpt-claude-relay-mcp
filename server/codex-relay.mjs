#!/usr/bin/env node
// codex-relay — 依存ゼロの MCP (stdio) サーバー。
// Claude Code から OpenAI Codex CLI (`codex exec --json`) を呼び出して結果を返す。
//
// - 認証は Codex CLI の ChatGPT ログインをそのまま使う（API キーは使わない）。
//   子プロセスからは OPENAI_API_KEY / CODEX_API_KEY を取り除き、
//   API キーでログインしている場合は実行を拒否する（CODEX_RELAY_ALLOW_API_KEY=1 で解除）。
// - プロンプトは stdin で渡すので、改行・引用符・日本語を含んでいてもエスケープ問題が起きない。
// - `codex mcp-server` サブコマンドは新しい Codex CLI で削除されたため、安定した `codex exec` を使う。

import { spawn } from "node:child_process";
import { closeSync, createWriteStream, existsSync, mkdirSync, openSync, readFileSync, readSync, readdirSync, statSync } from "node:fs";
import { delimiter, isAbsolute, join, resolve } from "node:path";
import os from "node:os";
import readline from "node:readline";

const SERVER_NAME = "codex-relay";
const SERVER_VERSION = "1.0.0";
const SUPPORTED_PROTOCOLS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];
const FALLBACK_PROTOCOL = "2025-06-18";

const DEFAULT_TIMEOUT_SEC = positiveNumber(process.env.CODEX_RELAY_TIMEOUT_SEC) ?? 1800;
const MAX_TIMEOUT_SEC = 4 * 3600;
const HEARTBEAT_MS = 60_000;
const NO_PROGRESS_MAX_SEC = 29 * 60;
const ALLOW_API_KEY = process.env.CODEX_RELAY_ALLOW_API_KEY === "1";
const LOG_DIR = process.env.CODEX_RELAY_LOG_DIR || join(os.tmpdir(), "codex-relay");
const SANDBOXES = ["read-only", "workspace-write"];
const IS_WIN = process.platform === "win32";
const CODEX_HOME = process.env.CODEX_HOME || join(os.homedir(), ".codex");

const SERVER_INSTRUCTIONS = [
  "codex-relay runs the OpenAI Codex CLI (`codex exec`) on the user's ChatGPT login — no API key, no per-call billing.",
  "Use `codex` to start a new Codex thread and `codex_reply` with the returned thread_id to continue it.",
  "Codex cannot see this conversation: every prompt must be self-contained (goal, context, file paths, constraints, expected report).",
  "Always pass an absolute `cwd`. Use sandbox `read-only` for discussion/review and `workspace-write` only when Codex should edit files.",
  "Never trust Codex's self-report: verify its changes yourself (git diff, tests).",
  "Every result reports the Codex model and reasoning effort actually used; tell the user which model/effort Codex is running with.",
].join("\n");

// ---------------------------------------------------------------------------
// JSON-RPC over stdio
// ---------------------------------------------------------------------------

function send(msg) {
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...msg }) + "\n");
}
const reply = (id, result) => send({ id, result });
const replyError = (id, code, message) => send({ id, error: { code, message } });
const notify = (method, params) => send({ method, params });

function log(...args) {
  // stdout は JSON-RPC 専用。診断メッセージは stderr へ。
  process.stderr.write(`[${SERVER_NAME}] ${args.join(" ")}\n`);
}

/** requestId -> { cancel: () => void } */
const inflight = new Map();
/** 同じ cwd で同時に複数の書き込みジョブを走らせないためのロック */
const writeLocks = new Set();
/** thread_id -> 前回の実行設定（codex_reply の既定値に使う） */
const threadSettings = new Map();
/** 実行中の子プロセス（終了時にまとめて止める） */
const children = new Set();

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  if (!line.trim()) return;
  let msg;
  try {
    msg = JSON.parse(line);
  } catch {
    send({ id: null, error: { code: -32700, message: "Parse error" } });
    return;
  }
  handleMessage(msg).catch((err) => {
    log("unhandled:", err?.stack || err);
    if (msg && msg.id !== undefined && msg.method) replyError(msg.id, -32603, String(err?.message || err));
  });
});
rl.on("close", () => shutdown(0));
process.stdout.on("error", () => shutdown(0)); // クライアントがパイプを閉じた
process.on("SIGTERM", () => shutdown(0));
process.on("SIGINT", () => shutdown(0));

function shutdown(code) {
  for (const child of children) killTree(child);
  setTimeout(() => process.exit(code), 200).unref();
}

async function handleMessage(msg) {
  if (Array.isArray(msg)) {
    for (const m of msg) await handleMessage(m);
    return;
  }
  const { id, method, params } = msg;
  if (!method) return; // クライアントからのレスポンス（使わない）

  switch (method) {
    case "initialize": {
      const requested = params?.protocolVersion;
      reply(id, {
        protocolVersion: SUPPORTED_PROTOCOLS.includes(requested) ? requested : FALLBACK_PROTOCOL,
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: SERVER_NAME, title: "Codex Relay", version: SERVER_VERSION },
        instructions: SERVER_INSTRUCTIONS,
      });
      return;
    }
    case "notifications/initialized":
      return;
    case "ping":
      reply(id, {});
      return;
    case "tools/list":
      reply(id, { tools: TOOLS });
      return;
    case "tools/call": {
      const handler = HANDLERS[params?.name];
      if (!handler) {
        replyError(id, -32602, `Unknown tool: ${params?.name}`);
        return;
      }
      const ctx = makeContext(id, params?._meta?.progressToken);
      try {
        const result = await handler(params?.arguments ?? {}, ctx);
        if (!ctx.cancelled) reply(id, result);
      } catch (err) {
        if (!ctx.cancelled) reply(id, toolError(err instanceof UserError ? err.message : `Internal error: ${err?.message || err}`));
        if (!(err instanceof UserError)) log("tool error:", err?.stack || err);
      } finally {
        inflight.delete(id);
      }
      return;
    }
    case "notifications/cancelled": {
      const job = inflight.get(params?.requestId);
      if (job) job.cancel(params?.reason);
      return;
    }
    default:
      if (method.startsWith("notifications/")) return;
      if (id !== undefined) replyError(id, -32601, `Method not found: ${method}`);
  }
}

function makeContext(requestId, progressToken) {
  let progress = 0;
  const ctx = {
    cancelled: false,
    onCancel: null,
    hasProgress: progressToken !== undefined,
    progress(message) {
      if (progressToken === undefined) return;
      progress += 1;
      notify("notifications/progress", { progressToken, progress, message: String(message).slice(0, 200) });
    },
  };
  inflight.set(requestId, {
    cancel(reason) {
      ctx.cancelled = true;
      log(`request ${requestId} cancelled${reason ? `: ${reason}` : ""}`);
      ctx.onCancel?.();
    },
  });
  return ctx;
}

class UserError extends Error {}

const toolText = (text, isError = false) => ({ content: [{ type: "text", text }], ...(isError ? { isError: true } : {}) });
const toolError = (text) => toolText(text, true);

// ---------------------------------------------------------------------------
// Tool definitions
// ---------------------------------------------------------------------------

const COMMON_PROPS = {
  cwd: {
    type: "string",
    description: "Absolute path of the working directory (normally the project root). Defaults to the directory Claude Code was started in.",
  },
  sandbox: {
    type: "string",
    enum: SANDBOXES,
    description:
      "read-only: Codex may read files and run read-only commands (discussion, review, debugging analysis). " +
      "workspace-write: Codex may also edit files inside cwd (implementation). " +
      "codex: defaults to read-only. codex_reply: defaults to the thread's previous setting.",
  },
  model: { type: "string", description: "Override the Codex model. Omit to use ~/.codex/config.toml." },
  reasoning_effort: {
    type: "string",
    description:
      "Override model_reasoning_effort (e.g. low, medium, high, xhigh; codex_status lists the levels the current model supports). Omit to use ~/.codex/config.toml.",
  },
  network_access: {
    type: "boolean",
    description: "Allow network access inside the workspace-write sandbox (e.g. installing packages). Default false.",
  },
  images: {
    type: "array",
    items: { type: "string" },
    description: "Absolute paths of image files to attach (screenshots, mockups).",
  },
  timeout_sec: {
    type: "number",
    description: `Stop Codex after this many seconds (default ${DEFAULT_TIMEOUT_SEC}, max ${MAX_TIMEOUT_SEC}). Partial output and the thread_id are still returned, so you can continue with codex_reply.`,
  },
  skip_git_repo_check: {
    type: "boolean",
    description: "Allow workspace-write outside a git repository. read-only runs always skip the check.",
  },
};

const TOOLS = [
  {
    name: "codex",
    title: "Codex: start a new thread",
    description:
      "Start a new OpenAI Codex agent thread with a prompt and wait for it to finish. " +
      "Codex works autonomously inside `cwd` (reads files, runs commands, and edits files when sandbox=workspace-write). " +
      "Codex cannot see this conversation, so the prompt must be self-contained. " +
      "Returns Codex's final message plus a footer with thread_id, changed files, commands it ran and token usage. " +
      "Runs on the user's ChatGPT subscription via the Codex CLI (no API key).",
    inputSchema: {
      type: "object",
      properties: {
        prompt: { type: "string", description: "Self-contained instructions for Codex." },
        ...COMMON_PROPS,
      },
      required: ["prompt"],
      additionalProperties: false,
    },
    annotations: { title: "Codex: start a new thread", readOnlyHint: false, destructiveHint: false, openWorldHint: true },
  },
  {
    name: "codex_reply",
    title: "Codex: continue a thread",
    description:
      "Send a follow-up message to an existing Codex thread (keeps Codex's full context: what it read, ran and changed). " +
      "Use it for discussion rounds and for review→fix iterations. Settings (cwd, sandbox, model…) default to the thread's previous run.",
    inputSchema: {
      type: "object",
      properties: {
        thread_id: { type: "string", description: "thread_id returned by a previous codex / codex_reply call." },
        prompt: { type: "string", description: "Follow-up message for Codex." },
        ...COMMON_PROPS,
      },
      required: ["thread_id", "prompt"],
      additionalProperties: false,
    },
    annotations: { title: "Codex: continue a thread", readOnlyHint: false, destructiveHint: false, openWorldHint: true },
  },
  {
    name: "codex_status",
    title: "Codex: check setup",
    description:
      "Check that the Codex CLI is installed and logged in with ChatGPT (free with the subscription, no API billing). " +
      "Shows the CLI version, login method and relay settings. Does not call the model.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    annotations: { title: "Codex: check setup", readOnlyHint: true, openWorldHint: false },
  },
];

const HANDLERS = {
  codex: (args, ctx) => runTool("new", args, ctx),
  codex_reply: (args, ctx) => runTool("resume", args, ctx),
  codex_status: () => statusTool(),
};

// ---------------------------------------------------------------------------
// Codex CLI helpers
// ---------------------------------------------------------------------------

let codexCommand; // { cmd, pre, label } | null

function resolveCodex() {
  if (codexCommand !== undefined) return codexCommand;
  const override = process.env.CODEX_RELAY_CODEX_BIN;
  if (override) {
    codexCommand = /\.(c|m)?js$/i.test(override)
      ? { cmd: process.execPath, pre: [override], label: override }
      : { cmd: override, pre: [], label: override };
    return codexCommand;
  }
  if (!IS_WIN) {
    codexCommand = { cmd: "codex", pre: [], label: "codex (PATH)" };
    return codexCommand;
  }
  // Windows: npm の codex.cmd シムは引数のクォートが壊れやすいので、
  // その隣の node_modules/@openai/codex/bin/codex.js を node で直接起動する。
  for (const dir of (process.env.PATH || process.env.Path || "").split(delimiter)) {
    if (!dir) continue;
    const js = join(dir, "node_modules", "@openai", "codex", "bin", "codex.js");
    if (existsSync(js)) {
      codexCommand = { cmd: process.execPath, pre: [js], label: js };
      return codexCommand;
    }
  }
  for (const dir of (process.env.PATH || process.env.Path || "").split(delimiter)) {
    if (!dir) continue;
    const exe = join(dir, "codex.exe");
    if (existsSync(exe)) {
      codexCommand = { cmd: exe, pre: [], label: exe };
      return codexCommand;
    }
  }
  codexCommand = null;
  return codexCommand;
}

function childEnv() {
  const env = {};
  for (const [k, v] of Object.entries(process.env)) {
    const upper = k.toUpperCase();
    if (!ALLOW_API_KEY && (upper === "OPENAI_API_KEY" || upper === "CODEX_API_KEY")) continue;
    env[k] = v;
  }
  return env;
}

function killTree(child) {
  if (!child || child.exitCode !== null || child.killed) return;
  try {
    if (IS_WIN) {
      spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], { stdio: "ignore", windowsHide: true });
    } else {
      process.kill(-child.pid, "SIGTERM");
      setTimeout(() => {
        try {
          process.kill(-child.pid, "SIGKILL");
        } catch {}
      }, 5000).unref();
    }
  } catch {
    try {
      child.kill("SIGKILL");
    } catch {}
  }
}

function spawnCodex(args, { cwd, stdinText } = {}) {
  const codex = resolveCodex();
  if (!codex) {
    throw new UserError(
      "Codex CLI が見つかりません。`npm install -g @openai/codex` でインストールし、`codex login` で ChatGPT にログインしてください。" +
        "（場所を指定する場合は環境変数 CODEX_RELAY_CODEX_BIN）",
    );
  }
  const child = spawn(codex.cmd, [...codex.pre, ...args], {
    cwd,
    env: childEnv(),
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
    detached: !IS_WIN, // POSIX ではプロセスグループごと止められるようにする
  });
  children.add(child);
  child.on("close", () => children.delete(child));
  child.stdin.on("error", () => {}); // 早期終了時の EPIPE を無視
  child.stdin.end(stdinText ?? "", "utf8");
  return child;
}

/** 短いコマンドを実行して出力を集める（status 用） */
function capture(args, timeoutMs = 20_000) {
  return new Promise((resolvePromise) => {
    let out = "";
    let child;
    try {
      child = spawnCodex(args);
    } catch (err) {
      resolvePromise({ code: -1, out: err.message });
      return;
    }
    const timer = setTimeout(() => killTree(child), timeoutMs);
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (out += d));
    child.on("error", (err) => {
      clearTimeout(timer);
      resolvePromise({ code: -1, out: String(err.message) });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolvePromise({ code, out: out.trim() });
    });
  });
}

function classifyLogin(text) {
  if (/chatgpt/i.test(text)) return "chatgpt";
  if (/api key/i.test(text)) return "apikey";
  return "unknown";
}

let loginOk = false;
async function ensureChatGptLogin() {
  if (loginOk || ALLOW_API_KEY) return;
  const { code, out } = await capture(["login", "status"]);
  const method = classifyLogin(out);
  if (method === "chatgpt" && code === 0) {
    loginOk = true;
    return;
  }
  if (method === "apikey") {
    throw new UserError(
      "Codex CLI が API キーでログインしています。このリレーは従量課金を避けるため API キーでは動かしません。\n" +
        "`codex logout` → `codex login` で ChatGPT アカウントにログインし直してください。" +
        "（どうしても API キーを使う場合のみ CODEX_RELAY_ALLOW_API_KEY=1）",
    );
  }
  throw new UserError(`Codex CLI に ChatGPT でログインしていません。ターミナルで \`codex login\` を実行してください。\n(codex login status: ${out || `exit ${code}`})`);
}

// ---------------------------------------------------------------------------
// Tool implementations
// ---------------------------------------------------------------------------

function positiveNumber(v) {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : undefined;
}

function validate(mode, args) {
  const known = new Set(["prompt", "thread_id", ...Object.keys(COMMON_PROPS)]);
  for (const k of Object.keys(args)) if (!known.has(k)) throw new UserError(`Unknown argument: ${k}`);

  const prompt = typeof args.prompt === "string" ? args.prompt : "";
  if (!prompt.trim()) throw new UserError("`prompt` is required.");

  let threadId;
  if (mode === "resume") {
    threadId = String(args.thread_id ?? "").trim();
    if (!/^[\w.-]{1,128}$/.test(threadId)) throw new UserError("`thread_id` is required (the value returned by codex).");
  }
  const prev = threadId ? threadSettings.get(threadId) : undefined;

  const cwdRaw = args.cwd ?? prev?.cwd ?? process.cwd();
  const cwd = isAbsolute(cwdRaw) ? cwdRaw : resolve(process.cwd(), cwdRaw);
  if (!existsSync(cwd) || !statSync(cwd).isDirectory()) throw new UserError(`cwd が存在しないかディレクトリではありません: ${cwd}`);

  const sandbox = args.sandbox ?? prev?.sandbox ?? "read-only";
  if (!SANDBOXES.includes(sandbox)) throw new UserError(`sandbox must be one of: ${SANDBOXES.join(", ")}`);

  const model = args.model ?? prev?.model;
  if (model !== undefined && !/^[\w.:/-]{1,100}$/.test(model)) throw new UserError("Invalid model name.");

  const effort = args.reasoning_effort ?? prev?.effort;
  if (effort !== undefined && !/^[a-z]{1,20}$/.test(effort)) throw new UserError("Invalid reasoning_effort.");

  const network = Boolean(args.network_access ?? prev?.network ?? false);
  const skipGit = sandbox === "read-only" || Boolean(args.skip_git_repo_check ?? prev?.skipGit ?? false);

  const images = Array.isArray(args.images) ? args.images.map(String) : [];
  for (const img of images) {
    if (!isAbsolute(img) || !existsSync(img)) throw new UserError(`画像が見つかりません（絶対パスで指定）: ${img}`);
  }

  const timeoutSec = Math.min(positiveNumber(args.timeout_sec) ?? DEFAULT_TIMEOUT_SEC, MAX_TIMEOUT_SEC);
  return { prompt, threadId, cwd, sandbox, model, effort, network, skipGit, images, timeoutSec };
}

function buildArgs(mode, o) {
  const common = [];
  if (o.model) common.push("-m", o.model);
  if (o.effort) common.push("-c", `model_reasoning_effort="${o.effort}"`);
  if (o.sandbox === "workspace-write") common.push("-c", `sandbox_workspace_write.network_access=${o.network}`);
  if (o.skipGit) common.push("--skip-git-repo-check");
  for (const img of o.images) common.push(`--image=${img}`);

  if (mode === "new") {
    return ["exec", "--json", "-s", o.sandbox, "-C", o.cwd, ...common, "--", "-"];
  }
  // resume には -s / -C が無いので config 上書きと子プロセスの cwd で指定する
  return ["exec", "resume", "--json", "-c", `sandbox_mode="${o.sandbox}"`, ...common, "--", o.threadId, "-"];
}

function lockKey(cwd) {
  const p = resolve(cwd);
  return IS_WIN ? p.toLowerCase() : p;
}

// ---------------------------------------------------------------------------
// git スナップショット: Codex はシェル経由でもファイルを書き換えるので、
// file_change イベントだけでなく実行前後の git status を比べて変更を検出する。
// ---------------------------------------------------------------------------

function runGit(cwd, args, timeoutMs = 15_000) {
  return new Promise((resolvePromise) => {
    let out = "";
    let child;
    try {
      child = spawn("git", ["-C", cwd, ...args], { stdio: ["ignore", "pipe", "ignore"], windowsHide: true });
    } catch {
      resolvePromise(null);
      return;
    }
    const timer = setTimeout(() => killTree(child), timeoutMs);
    child.stdout.on("data", (d) => (out += d.toString("utf8")));
    child.on("error", () => {
      clearTimeout(timer);
      resolvePromise(null);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolvePromise(code === 0 ? out : null);
    });
  });
}

async function gitSnapshot(cwd) {
  const top = (await runGit(cwd, ["rev-parse", "--show-toplevel"]))?.trim();
  if (!top) return null;
  const raw = await runGit(top, ["status", "--porcelain=v1", "-z", "-uall"]);
  if (raw === null) return null;
  const entries = new Map();
  const parts = raw.split("\0");
  for (let i = 0; i < parts.length && entries.size < 5000; i++) {
    const rec = parts[i];
    if (rec.length < 4) continue;
    const code = rec.slice(0, 2);
    const path = rec.slice(3);
    if (code[0] === "R" || code[0] === "C") i++; // 次の要素は元のパス
    let mtime = 0;
    let size = -1;
    try {
      const st = statSync(join(top, path));
      mtime = st.mtimeMs;
      size = st.size;
    } catch {}
    entries.set(path, { code, mtime, size });
  }
  return { top, entries };
}

function diffSnapshots(before, after) {
  if (!before || !after) return null;
  const changed = [];
  for (const [path, a] of after.entries) {
    const b = before.entries.get(path);
    if (!b || b.code !== a.code || b.mtime !== a.mtime || b.size !== a.size) changed.push({ path, code: a.code.trim() || "M" });
  }
  for (const path of before.entries.keys()) {
    if (!after.entries.has(path)) changed.push({ path, code: "reverted" });
  }
  return { changed, preexisting: before.entries.size };
}

async function runTool(mode, rawArgs, ctx) {
  const o = validate(mode, rawArgs);
  // progressToken が無いクライアントには heartbeat を送れない。
  // Claude Code の stdio アイドルタイムアウト（30 分）で結果ごと失う前に、自分で打ち切って thread_id を返す。
  if (!ctx.hasProgress && o.timeoutSec > NO_PROGRESS_MAX_SEC) {
    o.timeoutSec = NO_PROGRESS_MAX_SEC;
    o.timeoutClamped = true;
  }
  await ensureChatGptLogin();

  const key = lockKey(o.cwd);
  if (o.sandbox === "workspace-write") {
    if (writeLocks.has(key)) {
      throw new UserError(`同じディレクトリで別の workspace-write ジョブが実行中です: ${o.cwd}\n書き込み系のジョブは 1 ディレクトリにつき 1 つずつ実行してください。`);
    }
    writeLocks.add(key);
  }
  try {
    const before = o.sandbox === "workspace-write" ? await gitSnapshot(o.cwd) : null;
    const result = await execCodex(mode, o, ctx);
    if (before) result.gitDiff = diffSnapshots(before, await gitSnapshot(o.cwd));
    if (result.threadId) {
      threadSettings.set(result.threadId, {
        cwd: o.cwd,
        sandbox: o.sandbox,
        model: o.model,
        effort: o.effort,
        network: o.network,
        skipGit: o.skipGit && o.sandbox !== "read-only" ? true : undefined,
      });
    }
    return formatResult(result, o);
  } finally {
    writeLocks.delete(key);
  }
}

function execCodex(mode, o, ctx) {
  return new Promise((resolvePromise, rejectPromise) => {
    const started = Date.now();
    const state = {
      threadId: o.threadId,
      messages: [],
      commands: [],
      files: new Map(),
      warnings: new Set(),
      errors: [],
      usage: null,
      turnFailed: null,
      status: "completed",
      exitCode: null,
      stderrTail: "",
      logFile: null,
    };

    let logStream = null;
    try {
      mkdirSync(LOG_DIR, { recursive: true });
      const stamp = new Date().toISOString().replace(/[:.]/g, "-");
      state.logFile = join(LOG_DIR, `${stamp}-${mode}-${Math.random().toString(36).slice(2, 8)}.jsonl`);
      logStream = createWriteStream(state.logFile, { flags: "a" });
      logStream.on("error", () => {
        logStream = null; // ログが書けなくても本処理は止めない
      });
    } catch {
      state.logFile = null;
    }

    let child;
    try {
      child = spawnCodex(buildArgs(mode, o), { cwd: o.cwd, stdinText: o.prompt });
    } catch (err) {
      logStream?.end();
      rejectPromise(err);
      return;
    }

    ctx.progress(mode === "new" ? "Codex を起動しました" : `Codex スレッド ${o.threadId} を再開しました`);
    const heartbeat = setInterval(() => {
      const sec = Math.round((Date.now() - started) / 1000);
      ctx.progress(`Codex 作業中… ${sec}s`);
    }, HEARTBEAT_MS);
    const timer = setTimeout(() => {
      state.status = "timeout";
      killTree(child);
    }, o.timeoutSec * 1000);
    ctx.onCancel = () => {
      state.status = "cancelled";
      killTree(child);
    };

    const out = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
    out.on("line", (line) => {
      logStream?.write(line + "\n");
      let ev;
      try {
        ev = JSON.parse(line);
      } catch {
        return;
      }
      handleEvent(ev, state, ctx);
    });
    child.stderr.on("data", (d) => {
      state.stderrTail = (state.stderrTail + d.toString("utf8")).slice(-4000);
    });
    let finished = false;
    const finish = (code) => {
      if (finished) return;
      finished = true;
      clearInterval(heartbeat);
      clearTimeout(timer);
      logStream?.end();
      state.exitCode = code;
      state.durationSec = (Date.now() - started) / 1000;
      if (state.status === "completed" && (code !== 0 || state.turnFailed || state.errors.length)) state.status = "failed";
      resolvePromise(state);
    };
    child.on("error", (err) => {
      state.errors.push(`spawn error: ${err.message}`);
      if (child.pid === undefined) finish(-1); // 起動自体に失敗した場合は close が来ないことがある
    });
    child.on("close", (code) => finish(code));
  });
}

function handleEvent(ev, state, ctx) {
  switch (ev.type) {
    case "thread.started":
      state.threadId = ev.thread_id || state.threadId;
      break;
    case "item.started":
      if (ev.item?.type === "command_execution") ctx.progress(`$ ${String(ev.item.command).slice(0, 150)}`);
      break;
    case "item.completed": {
      const item = ev.item || {};
      switch (item.type) {
        case "agent_message":
          state.messages.push(String(item.text ?? ""));
          break;
        case "command_execution":
          state.commands.push({ command: String(item.command ?? ""), exit: item.exit_code, status: item.status });
          break;
        case "file_change":
          for (const c of item.changes || []) state.files.set(c.path, c.kind);
          ctx.progress(`ファイル変更: ${(item.changes || []).map((c) => c.path).join(", ").slice(0, 150)}`);
          break;
        case "mcp_tool_call":
          state.commands.push({ command: `[mcp] ${item.server ?? ""}.${item.tool ?? ""}`, exit: item.status === "failed" ? 1 : 0, status: item.status });
          break;
        case "web_search":
          state.commands.push({ command: `[web_search] ${item.query ?? ""}`, exit: 0, status: "completed" });
          break;
        case "error":
          // 設定ファイルの警告など、ターンを止めない通知
          state.warnings.add(String(item.message ?? ""));
          break;
      }
      break;
    }
    case "turn.completed":
      state.usage = ev.usage || null;
      break;
    case "turn.failed":
      state.turnFailed = ev.error?.message || "turn failed";
      break;
    case "error":
      state.errors.push(String(ev.message ?? "unknown error"));
      break;
  }
}

const KIND_MARK = { add: "A", update: "M", delete: "D" };
const shownWarnings = new Set();

/** `"C:\...\powershell.exe" -Command '...'` や `/bin/bash -lc '...'` の包みを外して読みやすくする */
function prettyCommand(cmd) {
  return String(cmd)
    .replace(/\s+/g, " ")
    .replace(/^"?[^"]*?(?:powershell|pwsh)(?:\.exe)?"?\s+(?:-NoProfile\s+)?-Command\s+/i, "")
    .replace(/^(?:\/usr)?\/bin\/(?:ba|z)?sh\s+-l?c\s+/, "");
}

// ---------------------------------------------------------------------------
// モデルと思考レベル（reasoning effort）の取得
//   1. Codex のセッション記録 ($CODEX_HOME/sessions/**/rollout-*-<thread_id>.jsonl) の turn_context
//      … 実際にそのターンで使われた値
//   2. 取れなければ 指定値 → ~/.codex/config.toml の既定値
//   思考レベルが未指定のときは models_cache.json のモデル既定値を使う
// ---------------------------------------------------------------------------

/** ~/.codex/config.toml のトップレベルにある model / model_reasoning_effort / profile を読む（簡易パース） */
function readConfigDefaults() {
  let text;
  try {
    text = readFileSync(join(CODEX_HOME, "config.toml"), "utf8");
  } catch {
    return {};
  }
  const out = {};
  for (const line of text.split(/\r?\n/)) {
    if (/^\s*\[/.test(line)) break; // テーブルより前（トップレベル）だけ見る
    const m = line.match(/^\s*(model|model_reasoning_effort|profile)\s*=\s*(?:"([^"]*)"|'([^']*)')/);
    if (m) out[m[1]] = m[2] ?? m[3];
  }
  return out;
}

/** slug -> { defaultEffort, levels[] } */
function readModelsCache() {
  const map = new Map();
  try {
    const j = JSON.parse(readFileSync(join(CODEX_HOME, "models_cache.json"), "utf8"));
    for (const m of j.models || []) {
      const slug = m.slug ?? m.id;
      if (!slug) continue;
      map.set(slug, {
        defaultEffort: m.default_reasoning_level ?? m.default_reasoning_effort,
        levels: (m.supported_reasoning_levels || []).map((x) => (typeof x === "string" ? x : x.effort)).filter(Boolean),
      });
    }
  } catch {}
  return map;
}

const rolloutPaths = new Map();

function findRollout(threadId) {
  if (!threadId) return null;
  const cached = rolloutPaths.get(threadId);
  if (cached && existsSync(cached)) return cached;
  const root = join(CODEX_HOME, "sessions");
  const desc = (dir) => {
    try {
      return readdirSync(dir).sort().reverse();
    } catch {
      return [];
    }
  };
  const suffix = `${threadId}.jsonl`;
  for (const y of desc(root))
    for (const m of desc(join(root, y)))
      for (const d of desc(join(root, y, m)))
        for (const f of desc(join(root, y, m, d))) {
          if (f.endsWith(suffix)) {
            const p = join(root, y, m, d, f);
            rolloutPaths.set(threadId, p);
            return p;
          }
        }
  return null;
}

/** セッション記録から最後のターンの model / effort を取り出す */
function readTurnSettings(path) {
  let text;
  try {
    const size = statSync(path).size;
    const MAX = 32 * 1024 * 1024;
    if (size <= MAX) {
      text = readFileSync(path, "utf8");
    } else {
      // 巨大なセッションは末尾だけ読む
      const len = 16 * 1024 * 1024;
      const buf = Buffer.alloc(len);
      const fd = openSync(path, "r");
      try {
        readSync(fd, buf, 0, len, size - len);
      } finally {
        closeSync(fd);
      }
      text = buf.toString("utf8");
    }
  } catch {
    return null;
  }
  let found = null;
  for (const line of text.split("\n")) {
    if (!line.includes('"turn_context"')) continue;
    try {
      const e = JSON.parse(line);
      if (e.type !== "turn_context" || !e.payload) continue;
      const p = e.payload;
      found = {
        model: p.model ?? p.collaboration_mode?.settings?.model,
        effort: p.effort ?? p.collaboration_mode?.settings?.reasoning_effort ?? null,
      };
    } catch {}
  }
  return found;
}

/** 表示用: { model, effort, effortIsDefault, levels, source } */
function describeModel({ threadId, model, effort } = {}) {
  const cfg = readConfigDefaults();
  const cache = readModelsCache();
  let source = "config";
  let m;
  let e;
  const rollout = findRollout(threadId);
  const turn = rollout ? readTurnSettings(rollout) : null;
  if (turn?.model) {
    m = turn.model;
    e = turn.effort;
    source = "session";
  } else {
    m = model ?? cfg.model;
    e = effort ?? cfg.model_reasoning_effort;
    if (model || effort) source = "argument";
  }
  const info = m ? cache.get(m) : undefined;
  let effortIsDefault = false;
  if (!e && info?.defaultEffort) {
    e = info.defaultEffort;
    effortIsDefault = true;
  }
  return { model: m, effort: e, effortIsDefault, levels: info?.levels ?? [], defaultEffort: info?.defaultEffort, profile: cfg.profile, source };
}

function modelLine(d) {
  const sourceNote = {
    session: "Codex のセッション記録",
    argument: "指定値",
    config: "~/.codex/config.toml",
  }[d.source];
  const model = d.model ?? "不明（Codex CLI の既定）";
  const effort = d.effort ? `${d.effort}${d.effortIsDefault ? "（モデル既定）" : ""}` : "不明（モデル既定）";
  return `model: ${model} | reasoning effort (思考レベル): ${effort}  [${sourceNote}]`;
}

function formatResult(s, o) {
  const lines = [];
  const final = s.messages.at(-1);
  if (final) lines.push(final.trim());
  else lines.push("(Codex は最終メッセージを返しませんでした)");

  lines.push("", "---", "[codex-relay]");
  const statusNote = {
    completed: "completed",
    failed: "FAILED",
    timeout:
      `TIMEOUT after ${o.timeoutSec}s — partial result. Continue with codex_reply (e.g. "続けてください").` +
      (o.timeoutClamped ? " (clamped because the client sent no progressToken)" : ""),
    cancelled: "CANCELLED",
  }[s.status];
  lines.push(`status: ${statusNote}`);
  lines.push(modelLine(describeModel({ threadId: s.threadId, model: o.model, effort: o.effort })));
  if (s.threadId) lines.push(`thread_id: ${s.threadId}  (codex_reply で続けられます)`);
  lines.push(`sandbox: ${o.sandbox}${o.sandbox === "workspace-write" && o.network ? " +network" : ""} | cwd: ${o.cwd} | ${s.durationSec?.toFixed(1)}s`);

  if (s.gitDiff) {
    const { changed, preexisting } = s.gitDiff;
    const shown = changed.slice(0, 100).map((c) => `${c.code} ${c.path}`);
    lines.push(
      `files changed in this run (git status before/after, ${changed.length}): ${shown.join(", ") || "none"}${changed.length > 100 ? ", …" : ""}`,
    );
    if (preexisting) lines.push(`note: ${preexisting} file(s) were already modified/untracked before this run`);
  } else if (s.files.size) {
    lines.push(`files changed by Codex (${s.files.size}): ` + [...s.files].map(([p, k]) => `${KIND_MARK[k] ?? k} ${p}`).join(", "));
  } else if (o.sandbox === "workspace-write") {
    lines.push("files changed: unknown (not a git repository) — check the working tree yourself");
  }
  if (s.commands.length) {
    const shown = s.commands.slice(-40).map((c) => {
      const ok = c.exit === 0 || c.exit === undefined || c.exit === null;
      return `  ${ok ? "ok " : `x(${c.exit})`} ${prettyCommand(c.command).slice(0, 160)}`;
    });
    lines.push(`commands run by Codex (${s.commands.length}${s.commands.length > 40 ? ", last 40" : ""}):`, ...shown);
  }
  if (s.messages.length > 1) lines.push(`intermediate messages: ${s.messages.length - 1} (see log)`);
  if (s.usage) {
    const u = s.usage;
    lines.push(
      `tokens: in ${u.input_tokens ?? "?"} (cached ${u.cached_input_tokens ?? 0}) / out ${u.output_tokens ?? "?"} (reasoning ${u.reasoning_output_tokens ?? 0}) — ChatGPT plan usage, not API billing`,
    );
  }
  if (s.turnFailed) lines.push(`turn failed: ${s.turnFailed}`);
  for (const e of s.errors) lines.push(`error: ${e}`);
  if (s.status === "failed" && s.stderrTail.trim()) lines.push(`stderr (tail):\n${s.stderrTail.trim().slice(-1500)}`);
  if (s.status === "failed" && s.exitCode !== 0) lines.push(`exit code: ${s.exitCode}`);
  // 設定ファイルの警告などは毎回同じなので、サーバー起動中に 1 回だけ表示する
  const warnings = [...s.warnings].filter((w) => w && !shownWarnings.has(w));
  for (const w of warnings) shownWarnings.add(w);
  if (warnings.length) lines.push(`codex warnings: ${warnings.map((w) => w.replace(/\s+/g, " ")).join(" / ").slice(0, 600)}`);
  if (s.logFile) lines.push(`log: ${s.logFile}`);

  return toolText(lines.join("\n"), s.status !== "completed");
}

async function statusTool() {
  const codex = resolveCodex();
  const lines = [`${SERVER_NAME} ${SERVER_VERSION} (node ${process.version}, ${process.platform})`];
  if (!codex) {
    lines.push("codex: NOT FOUND — `npm install -g @openai/codex` を実行してください");
    return toolError(lines.join("\n"));
  }
  lines.push(`codex command: ${codex.label}`);
  const ver = await capture(["--version"]);
  lines.push(`codex version: ${ver.out || `exit ${ver.code}`}`);
  const login = await capture(["login", "status"]);
  const method = classifyLogin(login.out);
  lines.push(`login: ${login.out || `exit ${login.code}`}`);

  const apiEnv = Object.keys(process.env).filter((k) => ["OPENAI_API_KEY", "CODEX_API_KEY"].includes(k.toUpperCase()));
  if (apiEnv.length) lines.push(`env: ${apiEnv.join(", ")} が設定されていますが、${ALLOW_API_KEY ? "CODEX_RELAY_ALLOW_API_KEY=1 のため子プロセスに渡します" : "子プロセスからは取り除いています"}`);
  const d = describeModel();
  lines.push(`current default ${modelLine(d)}`);
  if (d.profile) lines.push(`note: profile "${d.profile}" が設定されています。実際の値は各実行結果の model 行で確認してください`);
  if (d.levels.length) lines.push(`supported reasoning efforts for ${d.model}: ${d.levels.join(", ")}${d.defaultEffort ? ` (モデル既定: ${d.defaultEffort})` : ""}`);
  lines.push(`default timeout: ${DEFAULT_TIMEOUT_SEC}s | logs: ${LOG_DIR}`);

  let ok = true;
  if (method === "chatgpt" && login.code === 0) {
    lines.push("=> OK: ChatGPT ログインで動作します（API 従量課金なし）");
    loginOk = true;
  } else if (method === "apikey") {
    ok = ALLOW_API_KEY;
    lines.push(ALLOW_API_KEY ? "=> 注意: API キーで動作します（従量課金されます）" : "=> NG: API キーでログイン中。`codex logout` → `codex login` で ChatGPT に切り替えてください");
  } else {
    ok = false;
    lines.push("=> NG: ログインしていません。ターミナルで `codex login` を実行してください");
  }
  return toolText(lines.join("\n"), !ok);
}

log(`started (pid ${process.pid})`);
