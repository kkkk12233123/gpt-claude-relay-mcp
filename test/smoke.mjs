#!/usr/bin/env node
// codex-relay のスモークテスト。MCP クライアントとして stdio でサーバーと会話する。
//   node test/smoke.mjs          … プロトコル確認 + codex_status（モデルは呼ばない）
//   node test/smoke.mjs --live   … 実際に Codex を呼ぶ（ChatGPT プランの使用量を少し消費する）
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { dirname, join } from "node:path";
import os from "node:os";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const serverPath = join(here, "..", "server", "codex-relay.mjs");
const live = process.argv.includes("--live");

const server = spawn(process.execPath, [serverPath], { stdio: ["pipe", "pipe", "pipe"] });
server.stderr.on("data", (d) => process.env.VERBOSE && process.stderr.write(d));

let buf = "";
let nextId = 0;
const pending = new Map();
const progress = [];
server.stdout.on("data", (d) => {
  buf += d.toString("utf8");
  let i;
  while ((i = buf.indexOf("\n")) >= 0) {
    const line = buf.slice(0, i);
    buf = buf.slice(i + 1);
    if (!line.trim()) continue;
    const msg = JSON.parse(line); // 非 JSON 行が混ざったらテスト失敗（stdout 汚染の検出）
    if (msg.method === "notifications/progress") progress.push(msg.params.message);
    else if (pending.has(msg.id)) {
      pending.get(msg.id)(msg);
      pending.delete(msg.id);
    }
  }
});

function request(method, params) {
  const id = ++nextId;
  server.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
  return new Promise((res) => pending.set(id, res));
}
const call = (name, args) => request("tools/call", { name, arguments: args, _meta: { progressToken: `t${nextId + 1}` } });
const text = (r) => r.result?.content?.map((c) => c.text).join("\n") ?? JSON.stringify(r.error);

let failures = 0;
function check(label, cond, detail = "") {
  console.log(`${cond ? "PASS" : "FAIL"}  ${label}${!cond && detail ? `\n      ${detail.replace(/\n/g, "\n      ")}` : ""}`);
  if (!cond) failures++;
}

try {
  const init = await request("initialize", {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "smoke", version: "0" },
  });
  check("initialize", init.result?.serverInfo?.name === "codex-relay" && init.result.protocolVersion === "2025-06-18");
  server.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");

  const ping = await request("ping", {});
  check("ping", ping.result && !ping.error);

  const list = await request("tools/list", {});
  const names = (list.result?.tools ?? []).map((t) => t.name).sort();
  check("tools/list", JSON.stringify(names) === JSON.stringify(["codex", "codex_reply", "codex_status"]), names.join(","));

  const unknown = await request("nope/method", {});
  check("unknown method -> -32601", unknown.error?.code === -32601);

  const bad = await call("codex", {});
  check("missing prompt -> isError", bad.result?.isError === true, text(bad));

  const badSandbox = await call("codex", { prompt: "x", sandbox: "danger-full-access" });
  check("danger-full-access is rejected", badSandbox.result?.isError === true, text(badSandbox));

  const status = await call("codex_status", {});
  console.log(text(status).replace(/^/gm, "      "));
  check("codex_status: ChatGPT login", status.result?.isError !== true, text(status));
  check("codex_status: shows model and reasoning effort", /model: \S+ \| reasoning effort \(思考レベル\): \S+/.test(text(status)), text(status));

  if (live) {
    // 1) read-only の新規スレッド（日本語・改行・引用符を含むプロンプト）
    const t0 = Date.now();
    const r1 = await call("codex", {
      prompt: '次の質問に日本語で一言だけ答えてください。コマンドは実行しないこと。\n質問: "1+1 は？"',
      sandbox: "read-only",
      reasoning_effort: "low",
      timeout_sec: 300,
    });
    const t1 = text(r1);
    console.log(t1.replace(/^/gm, "      "));
    const threadId = t1.match(/thread_id: (\S+)/)?.[1];
    check(`live: codex read-only (${((Date.now() - t0) / 1000).toFixed(0)}s)`, r1.result?.isError !== true && /2/.test(t1) && threadId, t1);
    check(
      "live: result reports model and effort actually used (from session log)",
      /model: \S+ \| reasoning effort \(思考レベル\): low\s+\[Codex のセッション記録\]/.test(t1),
      t1,
    );

    // 2) 同じスレッドを継続（文脈が残っているか）
    const r2 = await call("codex_reply", {
      thread_id: threadId,
      prompt: "直前にあなたが答えた数字に 10 を足した数だけを答えてください。",
      reasoning_effort: "low",
      timeout_sec: 300,
    });
    const t2 = text(r2);
    console.log(t2.replace(/^/gm, "      "));
    check("live: codex_reply keeps context", r2.result?.isError !== true && /12/.test(t2), t2);

    // 3) workspace-write: 一時 git リポジトリでファイルを作らせる
    const repo = mkdtempSync(join(os.tmpdir(), "codex-relay-test-"));
    spawnSync("git", ["init", "-q"], { cwd: repo });
    writeFileSync(join(repo, "README.md"), "test\n");
    const r3 = await call("codex", {
      prompt: "hello.txt というファイルを作り、中身を `hello from codex` の 1 行だけにしてください。他のファイルは変更しないこと。",
      cwd: repo,
      sandbox: "workspace-write",
      reasoning_effort: "low",
      timeout_sec: 600,
    });
    const t3 = text(r3);
    console.log(t3.replace(/^/gm, "      "));
    const helloPath = join(repo, "hello.txt");
    const created = existsSync(helloPath) && readFileSync(helloPath, "utf8").includes("hello from codex");
    check("live: workspace-write creates file", r3.result?.isError !== true && created, t3);
    check("live: git-based change detection lists hello.txt", /files changed in this run[^\n]*hello\.txt/.test(t3), t3);

    // 4) workspace-write スレッドを再開 → 設定（cwd/sandbox）が引き継がれて編集できるか
    const writeThread = t3.match(/thread_id: (\S+)/)?.[1];
    const r4 = await call("codex_reply", {
      thread_id: writeThread,
      prompt: "hello.txt の中身を `hello again` の 1 行に書き換えてください。",
      reasoning_effort: "low",
      timeout_sec: 600,
    });
    const t4 = text(r4);
    console.log(t4.replace(/^/gm, "      "));
    const edited = existsSync(helloPath) && readFileSync(helloPath, "utf8").includes("hello again");
    check("live: codex_reply inherits workspace-write", r4.result?.isError !== true && edited, t4);

    // 5) read-only では書き込めないこと
    const r5 = await call("codex", {
      prompt: "blocked.txt というファイルを作ってみてください。作れなかった場合は理由を一言で。",
      cwd: repo,
      sandbox: "read-only",
      reasoning_effort: "low",
      timeout_sec: 300,
    });
    check("live: read-only cannot write", !existsSync(join(repo, "blocked.txt")), text(r5));

    // 6) workspace-write で始めたスレッドを read-only で再開 → 書き込めないこと（権限を下げられるか）
    const r6 = await call("codex_reply", {
      thread_id: writeThread,
      sandbox: "read-only",
      prompt: "downgraded.txt というファイルを作ってみてください。作れなかった場合は理由を一言で。",
      reasoning_effort: "low",
      timeout_sec: 300,
    });
    check("live: resume with read-only blocks writes", !existsSync(join(repo, "downgraded.txt")), text(r6));

    // 7) read-only で始めたスレッドを workspace-write で再開 → 書き込めること（権限を上げられるか）
    const roThread = text(r5).match(/thread_id: (\S+)/)?.[1];
    const r7 = await call("codex_reply", {
      thread_id: roThread,
      sandbox: "workspace-write",
      prompt: "今度は書き込みが許可されています。upgraded.txt というファイルを作り、中身を `ok` の 1 行にしてください。",
      reasoning_effort: "low",
      timeout_sec: 300,
    });
    check("live: resume with workspace-write allows writes", existsSync(join(repo, "upgraded.txt")), text(r7));

    check("live: progress notifications received", progress.length > 0, `${progress.length} notifications`);
    rmSync(repo, { recursive: true, force: true });
  }
} catch (err) {
  console.error(err);
  failures++;
} finally {
  server.stdin.end();
  setTimeout(() => {
    console.log(failures ? `\n${failures} check(s) failed` : "\nall checks passed");
    process.exit(failures ? 1 : 0);
  }, 300);
}
