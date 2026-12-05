import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import { HerdrTgBridge } from "../src/bridge.ts";
import { StateStore } from "../src/state.ts";
import type { AppConfig, HcClient, HcRunOptions, HcTerminal, InlineButton, TelegramClient } from "../src/types.ts";

const temps: string[] = [];
const tmpDir = (p: string) => { const d = fs.mkdtempSync(path.join(os.tmpdir(), p)); temps.push(d); return d; };
afterEach(() => { while (temps.length) fs.rmSync(temps.pop()!, { recursive: true, force: true }); });

function createHarness(workdir: string, dataDir: string, defaultProject?: string) {
  const config: AppConfig = {
    bot_token: "123:abc",
    channel_id: -1001,
    discussion_group_id: -1002,
    hc_bin: "hc",
    data_dir: dataDir,
    herdr_space: "sp74656c656772616d0000000000000001",
    ...(defaultProject ? { default_project: defaultProject } : {}),
    default_engine: "pi",
    pi_args: [],
    agy_args: ["--dangerously-skip-permissions"],
    claude_args: [],
    projects: {
      shop: { cwd: workdir, keywords: ["цены", "ozon"] },
      jam: { cwd: workdir, keywords: ["canvas", "стикер"] },
    },
  };

  let nextTermNum = 1;
  let nextMsgId = 100;
  const terminals = new Map<string, HcTerminal>();
  const sentInputs: Array<{ addr: string; text: string; force: boolean }> = [];
  const interrupts: string[] = [];
  const kills: string[] = [];
  const runs: HcRunOptions[] = [];
  let screenText = "line A\nline B\n";

  const hc: HcClient = {
    async runBg(opts) {
      runs.push(opts);
      const addr = `t${nextTermNum++}`;
      const term: HcTerminal = {
        address: addr,
        state: "live",
        cwd: opts.cwd,
        labels: opts.labels,
        name: opts.name,
        status: { app: "pi", state: "working", msg: "Running" },
        turn: 0,
      };
      terminals.set(addr, term);
      return term;
    },
    async get(addr) {
      return terminals.get(addr) ?? null;
    },
    async send(addr, text, force = false) {
      sentInputs.push({ addr, text, force });
    },
    async interrupt(addr) {
      interrupts.push(addr);
    },
    async kill(addr) {
      kills.push(addr);
      const t = terminals.get(addr);
      if (t) {
        t.state = "finished";
        t.exit_code = 0;
      }
    },
    async read() {
      return screenText;
    },
    async put(_addr, localPath) {
      return `/remote/${path.basename(localPath)}`;
    },
    async ensureDir(d) {
      fs.mkdirSync(d, { recursive: true });
    },
    async readFileText(p) {
      return fs.existsSync(p) ? fs.readFileSync(p, "utf8") : null;
    },
    async readFileBytes(p) {
      return fs.existsSync(p) ? fs.readFileSync(p) : null;
    },
    async listDirFiles(d) {
      return fs.existsSync(d) ? fs.readdirSync(d).sort() : [];
    },
    subscribeEvents() {},
  };

  const comments: Array<{ id: number; threadId: number; text: string; buttons?: InlineButton[][] }> = [];
  const edits: Array<{ id: number; text: string }> = [];
  const photos: Array<{ threadId: number; names: string[]; caption?: string }> = [];
  const reactions: Array<{ messageId: number; emoji: string }> = [];
  const typings: number[] = [];

  const tg: TelegramClient = {
    async sendComment(threadId, text, buttons) {
      const id = nextMsgId++;
      comments.push({ id, threadId, text, buttons });
      return id;
    },
    async editComment(messageId, text) {
      edits.push({ id: messageId, text });
    },
    async sendPhotos(threadId, list, caption) {
      photos.push({ threadId, names: list.map((x) => x.name), caption });
    },
    async sendDocument() {},
    async react(messageId, emoji) {
      reactions.push({ messageId, emoji });
    },
    async sendTyping(threadId) {
      typings.push(threadId);
    },
  };

  const state = new StateStore(dataDir);
  const bridge = new HerdrTgBridge(config, state, hc, tg);
  return {
    config,
    state,
    bridge,
    terminals,
    runs,
    sentInputs,
    interrupts,
    kills,
    comments,
    edits,
    photos,
    reactions,
    typings,
    setScreenText: (s: string) => { screenText = s; },
  };
}

describe("HerdrTgBridge E2E", () => {
  it("spawns Herdr terminal on channel post, mirrors Herdr-manual assistant turns & screenshots without duplicating user text, and handles comments/buttons/respawn", async () => {
    const root = tmpDir("herdr-tg-bridge-");
    const workdir = path.join(root, "repo");
    const dataDir = path.join(root, "data");
    fs.mkdirSync(workdir, { recursive: true });

    const h = createHarness(workdir, dataDir);

    // 1. Ambiguous post -> asks with inline buttons (including home); picking #shop launches Pi with --session
    await h.bridge.handleChannelPost(9001, 51, "Аня просит проверить синхронизацию", []);
    assert.equal(h.runs.length, 0);
    assert.equal(h.comments.length, 1);
    assert.deepEqual(h.comments[0].buttons?.[0].map((b) => b.data), ["pick:9001:shop", "pick:9001:jam"]);
    assert.equal(h.comments[0].buttons?.[1]?.[0].data, "pick:9001:__home__");
    assert.deepEqual(h.reactions[0], { messageId: 9001, emoji: "👀" });
    assert.ok(h.typings.includes(9001));

    await h.bridge.handleProjectPick(9001, "shop");
    assert.ok(h.reactions.some((r) => r.messageId === 9001 && r.emoji === "⚡"));
    assert.equal(h.runs.length, 1);
    assert.equal(h.runs[0].labels.herdr_tg, "1");
    assert.equal(h.runs[0].labels.tg_thread, "9001");
    assert.equal(h.runs[0].labels["herdr.space"], "sp74656c656772616d0000000000000001");
    assert.match(h.runs[0].labels["herdr.tab"], /^tb[0-9a-f]{32}$/);
    const rec = h.state.getThread(9001)!;
    assert.equal(rec.terminal_addr, "t1");
    assert.equal(rec.engine, "pi");
    assert.ok(rec.session_file);

    // 2. Pi finishes turn 1 AND creates agent-os screenshots -> mirrored to Telegram comments
    fs.writeFileSync(
      rec.session_file,
      [
        JSON.stringify({ type: "message", message: { role: "user", content: "Аня просит проверить синхронизацию" } }),
        JSON.stringify({ type: "message", message: { role: "assistant", content: [{ type: "text", text: "Причина: таймаут API Ozon." }] } }),
      ].join("\n") + "\n",
    );
    const artDir = path.join(workdir, ".agent", "runs", "run-99", "artifacts");
    fs.mkdirSync(path.join(artDir, "screenshots"), { recursive: true });
    fs.writeFileSync(path.join(workdir, ".agent", "runs", "latest.json"), JSON.stringify({
      id: "run-99",
      status: "done",
      artifacts_dir: artDir,
      pr_url: "https://github.com/x/y/pull/9",
    }));
    fs.writeFileSync(path.join(artDir, "screenshots", "proof.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));

    const t1 = h.terminals.get("t1")!;
    t1.turn = 1;
    t1.status = { app: "pi", state: "idle" };
    await h.bridge.handleTerminalUpdate("t1", t1);

    assert.ok(h.comments.some((c) => c.text === "Причина: таймаут API Ozon."));
    assert.equal(h.photos.length, 1);
    assert.deepEqual(h.photos[0].names, ["proof.png"]);
    assert.ok(h.reactions.some((r) => r.messageId === 9001 && r.emoji === "👍"));

    // 3. User opens Herdr manually and types a follow-up directly in t1!
    // Thread must stay synced, user's manual message MUST NOT be echoed to Telegram, ONLY assistant's new reply!
    const commentsBeforeManual = h.comments.length;
    fs.appendFileSync(
      rec.session_file,
      [
        JSON.stringify({ type: "message", message: { role: "user", content: "А если увеличить ретраи до 3?" } }),
        JSON.stringify({ type: "message", message: { role: "assistant", content: [{ type: "text", text: "С 3 ретраями все 20 запросов прошли." }] } }),
      ].join("\n") + "\n",
    );
    t1.turn = 2;
    await h.bridge.handleTerminalUpdate("t1", t1);

    const newComments = h.comments.slice(commentsBeforeManual).map((c) => c.text);
    assert.deepEqual(newComments, ["С 3 ретраями все 20 запросов прошли."]);
    assert.equal(newComments.some((t) => t.includes("увеличить ретраи")), false);

    // 4. Blocked status -> posts Approve/Stop inline buttons; Approve sends /approve with force=true
    t1.status = { app: "pi", state: "blocked", kind: "question", msg: "[fix] Approval required" };
    await h.bridge.handleTerminalUpdate("t1", t1);
    const blockedMsg = h.comments.at(-1)!;
    assert.match(blockedMsg.text, /Approval required/);
    assert.equal(blockedMsg.buttons?.[0]?.[0].data, "act:9001:approve");

    await h.bridge.handleActionButton(9001, "approve");
    assert.deepEqual(h.sentInputs.at(-1), { addr: "t1", text: "/approve", force: true });

    // 5. Telegram comment forwards text, /screen reads screen, /stop interrupts, /kill finishes
    await h.bridge.handleComment(9001, "Скинь дифф", [], 777);
    assert.deepEqual(h.sentInputs.at(-1), { addr: "t1", text: "Скинь дифф", force: false });
    assert.ok(h.reactions.some((r) => r.messageId === 777 && r.emoji === "⚡"));

    h.setScreenText("Output line 1\nOutput line 2\n");
    await h.bridge.handleComment(9001, "/screen", [], 778);
    assert.match(h.comments.at(-1)!.text, /Output line 2/);

    await h.bridge.handleComment(9001, "/stop", [], 779);
    assert.deepEqual(h.interrupts, ["t1"]);

    await h.bridge.handleComment(9001, "/kill", [], 780);
    assert.deepEqual(h.kills, ["t1"]);

    // 6. Commenting on a finished thread automatically respawns Pi with the same --session file!
    await h.bridge.handleComment(9001, "Продолжай после рестарта", [], 781);
    assert.equal(h.runs.length, 2);
    assert.ok(h.runs[1].argv.includes("--session"));
    assert.ok(h.runs[1].argv.includes(rec.session_file));
    assert.ok(h.runs[1].argv.includes("Продолжай после рестарта"));
    assert.equal(h.runs[1].labels["herdr.space"], "sp74656c656772616d0000000000000001");
    assert.match(h.runs[1].labels["herdr.tab"], /^tb[0-9a-f]{32}$/);
    assert.notEqual(h.runs[1].labels["herdr.tab"], h.runs[0].labels["herdr.tab"]);
    assert.equal(h.state.getThread(9001)?.terminal_addr, "t2");
  });

  it("omits herdr.space and herdr.tab when herdr_space is disabled globally or per project", async () => {
    const root = tmpDir("herdr-tg-headless-");
    const workdir = path.join(root, "repo");
    const dataDir = path.join(root, "data");
    fs.mkdirSync(workdir, { recursive: true });

    const h = createHarness(workdir, dataDir);
    delete h.config.herdr_space;
    await h.bridge.handleChannelPost(9300, 70, "#shop Check pricehub", []);
    assert.equal(h.runs.length, 1);
    assert.equal(h.runs[0].labels["herdr.space"], undefined);
    assert.equal(h.runs[0].labels["herdr.tab"], undefined);

    h.config.herdr_space = "sp74656c656772616d0000000000000001";
    h.config.projects.jam.herdr_space = "";
    await h.bridge.handleChannelPost(9301, 71, "#jam Fix canvas", []);
    assert.equal(h.runs.length, 2);
    assert.equal(h.runs[1].labels["herdr.space"], undefined);
    assert.equal(h.runs[1].labels["herdr.tab"], undefined);
  });

  it("handles pending-thread comments (exact match, multi-match buttons, unknown project) and __home__ picker", async () => {
    const root = tmpDir("herdr-tg-pending-");
    const workdir = path.join(root, "repo");
    const dataDir = path.join(root, "data");
    fs.mkdirSync(workdir, { recursive: true });

    const h = createHarness(workdir, dataDir);
    h.config.projects["pricehub-awg-go"] = { cwd: path.join(workdir, "go"), keywords: ["pricehub"] };
    h.config.projects["pricehub-awg-tools"] = { cwd: path.join(workdir, "tools"), keywords: ["pricehub"] };

    // Post without match -> pending
    await h.bridge.handleChannelPost(9100, 60, "Check sync status", []);
    assert.ok(h.state.getPending(9100));

    // Unknown comment -> clear reply with inline project picker buttons + 🤔 reaction (never silent!)
    await h.bridge.handleComment(9100, "nonexistent", [], 9101);
    assert.ok(h.reactions.some((r) => r.messageId === 9101 && r.emoji === "🤔"));
    assert.match(h.comments.at(-1)!.text, /не найден/);
    assert.ok((h.comments.at(-1)!.buttons?.length ?? 0) > 0);

    // Multi-match ("pricehub") -> shows filtered buttons
    await h.bridge.handleComment(9100, "pricehub", [], 9102);
    const filteredButtons = h.comments.at(-1)!.buttons!;
    assert.deepEqual(filteredButtons[0].map((b) => b.data), ["pick:9100:pricehub-awg-go", "pick:9100:pricehub-awg-tools"]);

    // Exact single-match ("awg-go") -> launches immediately
    await h.bridge.handleComment(9100, "awg-go", [], 9103);
    assert.equal(h.runs.length, 1);
    assert.equal(h.state.getThread(9100)?.project, "pricehub-awg-go");
    assert.ok(h.reactions.some((r) => r.messageId === 9103 && r.emoji === "⚡"));

    // __home__ picker launches in os.homedir()
    await h.bridge.handleChannelPost(9200, 61, "Check something global", []);
    await h.bridge.handleProjectPick(9200, "__home__");
    assert.equal(h.runs.length, 2);
    assert.equal(h.state.getThread(9200)?.project, "home");
    assert.equal(h.runs[1].cwd, os.homedir());
  });
});
