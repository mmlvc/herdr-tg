import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import { type Bot, GrammyError } from "grammy";
import { createGrammyClient } from "../src/index.ts";
import type { ChooseProject } from "../src/project-context.ts";
import { CLOSED_THREAD_REACTION, HerdrTgBridge, type HerdrTgBridgeOptions } from "../src/bridge.ts";
import { StateStore } from "../src/state.ts";
import type { AppConfig, HcClient, HcRunOptions, HcTerminal, InlineButton, TelegramClient } from "../src/types.ts";

const temps: string[] = [];
const cleanups: Array<() => void> = [];
const tmpDir = (p: string) => { const d = fs.mkdtempSync(path.join(os.tmpdir(), p)); temps.push(d); return d; };
afterEach(() => {
  while (cleanups.length) cleanups.pop()!();
  while (temps.length) fs.rmSync(temps.pop()!, { recursive: true, force: true });
});

function createHarness(
  workdir: string,
  dataDir: string,
  defaultProject?: string,
  chooseProject: ChooseProject = async () => undefined,
  bridgeOpts?: HerdrTgBridgeOptions,
) {
  const config: AppConfig = {
    bot_token: "123:abc",
    channel_id: -1001,
    discussion_group_id: -1002,
    hc_bin: "hc",
    data_dir: dataDir,
    ...(defaultProject ? { default_project: defaultProject } : {}),
    default_engine: "pi",
    pi_args: [],
    agy_args: ["--dangerously-skip-permissions"],
    claude_args: [],
    codex_args: [],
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
  const rms: string[] = [];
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
    async rm(addr) {
      rms.push(addr);
      terminals.delete(addr);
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
  const channelReactions: Array<{ channelMsgId: number; emoji: string }> = [];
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
    async reactChannel(channelMsgId, emoji) {
      channelReactions.push({ channelMsgId, emoji });
    },
    async sendTyping(threadId) {
      typings.push(threadId);
    },
  };

  const state = new StateStore(dataDir);
  const bridge = new HerdrTgBridge(config, state, hc, tg, chooseProject, bridgeOpts);
  cleanups.push(() => bridge.stopAllTyping());
  return {
    config,
    state,
    bridge,
    terminals,
    runs,
    sentInputs,
    interrupts,
    kills,
    rms,
    comments,
    edits,
    photos,
    reactions,
    channelReactions,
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

    const h = createHarness(workdir, dataDir, undefined, async (text, projects) => {
      assert.match(text, /синхронизацию/);
      return { alias: "shop", project: projects.shop };
    });

    await h.bridge.handleChannelPost(9001, 51, "Аня просит проверить синхронизацию", []);
    assert.equal(h.comments.length, 1);
    assert.equal(h.comments[0].buttons, undefined);
    assert.equal(h.runs[0].cwd, workdir);
    assert.equal(h.reactions.some((r) => r.emoji === "👀"), false);
    assert.equal(h.channelReactions.some((r) => r.emoji === "👀"), false);
    assert.deepEqual(h.reactions[0], { messageId: 9001, emoji: "⚡" });
    assert.deepEqual(h.channelReactions[0], { channelMsgId: 51, emoji: "⚡" });
    assert.ok(h.typings.includes(9001));
    assert.equal(h.runs.length, 1);
    assert.equal(h.runs[0].labels.herdr_tg, "1");
    assert.equal(h.runs[0].labels.tg_thread, "9001");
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

    // 4. Blocked status -> posts Approve/Stop + session/project auto-approve inline buttons
    t1.status = { app: "pi", state: "blocked", kind: "question", msg: "[fix] Approval required" };
    await h.bridge.handleTerminalUpdate("t1", t1);
    const blockedMsg = h.comments.at(-1)!;
    assert.match(blockedMsg.text, /Approval required/);
    assert.equal(blockedMsg.buttons?.[0]?.[0].data, "act:9001:approve");
    assert.equal(blockedMsg.buttons?.[0]?.[1].data, "act:9001:stop");
    assert.equal(blockedMsg.buttons?.[1]?.[0].data, "act:9001:approve_session");
    assert.equal(blockedMsg.buttons?.[1]?.[1].data, "act:9001:approve_project");

    await h.bridge.handleActionButton(9001, "approve");
    assert.deepEqual(h.sentInputs.at(-1), { addr: "t1", text: "/approve", force: true });
    await h.bridge.handleActionButton(9001, "approve_session");
    assert.deepEqual(h.sentInputs.at(-1), { addr: "t1", text: "/approve --session", force: true });
    await h.bridge.handleActionButton(9001, "approve_project");
    assert.deepEqual(h.sentInputs.at(-1), { addr: "t1", text: "/approve --project", force: true });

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
    assert.deepEqual(h.rms, ["t1"]);

    // 6. Commenting on a finished thread automatically respawns Pi with the same --session file!
    await h.bridge.handleComment(9001, "Продолжай после рестарта", [], 781);
    assert.equal(h.runs.length, 2);
    assert.ok(h.runs[1].argv.includes("--session"));
    assert.ok(h.runs[1].argv.includes(rec.session_file));
    assert.ok(h.runs[1].argv.includes("Продолжай после рестарта"));
    assert.equal(h.state.getThread(9001)?.terminal_addr, "t2");
    assert.equal(h.state.getThread(9001)?.status_msg_id, h.comments.at(-1)!.id);
  });

  it("handles /close across pi, claude, cmd, pending, and untracked threads with resume instructions", async () => {
    const root = tmpDir("herdr-tg-close-");
    const workdir = path.join(root, "repo");
    const dataDir = path.join(root, "data");
    fs.mkdirSync(workdir, { recursive: true });

    const h = createHarness(workdir, dataDir, "shop");

    // 1. Live pi thread -> /close kills + removes terminal, edits status, posts resume hint, stays idempotent & respawnable
    await h.bridge.handleChannelPost(9400, 80, "#shop Check close", []);
    const piRec = h.state.getThread(9400)!;
    const origStatusId = piRec.status_msg_id!;

    await h.bridge.handleComment(9400, "/close", [], 9401);
    assert.deepEqual(h.kills, ["t1"]);
    assert.deepEqual(h.rms, ["t1"]);
    assert.equal(h.state.getThread(9400)?.last_status, "finished");
    assert.ok(h.edits.some((e) => e.id === origStatusId && /Закрыт `t1`/.test(e.text)));
    assert.ok(h.reactions.some((r) => r.messageId === 9401 && r.emoji === "👍"));
    assert.equal(h.reactions.filter((r) => r.messageId === 9400).at(-1)?.emoji, CLOSED_THREAD_REACTION);
    assert.equal(h.channelReactions.filter((r) => r.channelMsgId === 80).at(-1)?.emoji, CLOSED_THREAD_REACTION);
    const closeMsg = h.comments.at(-1)!.text;
    assert.match(closeMsg, /Тред закрыт/);
    assert.match(closeMsg, /В Telegram:.*напиши сообщение/i);
    assert.match(closeMsg, new RegExp(`pi --session ${piRec.session_file!.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`));

    // Racing terminal exit/turn event after /close must NOT overwrite closed-thread reaction with 👍
    await h.bridge.handleTerminalUpdate("t1", {
      address: "t1",
      state: "finished",
      cwd: workdir,
      labels: { herdr_tg: "1", tg_thread: "9400" },
      turn: 1,
      exit_code: 143,
    });
    assert.equal(h.reactions.filter((r) => r.messageId === 9400).at(-1)?.emoji, CLOSED_THREAD_REACTION);
    assert.equal(h.channelReactions.filter((r) => r.channelMsgId === 80).at(-1)?.emoji, CLOSED_THREAD_REACTION);

    // Idempotent repeat /close
    await h.bridge.handleComment(9400, "/close", [], 9402);
    assert.deepEqual(h.kills, ["t1"]);
    assert.deepEqual(h.rms, ["t1"]);

    // Follow-up comment respawns pi with same --session, updates status_msg_id, and switches thread reaction back to ⚡
    await h.bridge.handleComment(9400, "Продолжим", [], 9403);
    assert.equal(h.runs.length, 2);
    assert.ok(h.runs[1].argv.includes(piRec.session_file));
    assert.equal(h.state.getThread(9400)?.terminal_addr, "t2");
    assert.equal(h.state.getThread(9400)?.status_msg_id, h.comments.at(-1)!.id);
    assert.equal(h.reactions.filter((r) => r.messageId === 9400).at(-1)?.emoji, "⚡");
    assert.equal(h.channelReactions.filter((r) => r.channelMsgId === 80).at(-1)?.emoji, "⚡");

    // 2. /close@herdr_bot on claude thread -> includes claude -c
    await h.bridge.handleChannelPost(9500, 81, "#shop claude inspect auth", []);
    await h.bridge.handleComment(9500, "/close@herdr_bot", [], 9501);
    assert.ok(h.kills.includes("t3"));
    assert.ok(h.rms.includes("t3"));
    assert.equal(h.reactions.filter((r) => r.messageId === 9500).at(-1)?.emoji, CLOSED_THREAD_REACTION);
    assert.equal(h.channelReactions.filter((r) => r.channelMsgId === 81).at(-1)?.emoji, CLOSED_THREAD_REACTION);
    const claudeCloseMsg = h.comments.at(-1)!.text;
    assert.match(claudeCloseMsg, /claude -c/);
    assert.match(claudeCloseMsg, /`-c`/);

    // 2b. codex thread -> spawns with --no-daemon, /close mentions codex resume --last, follow-up respawns with codex resume --no-daemon --last
    await h.bridge.handleChannelPost(9550, 85, "#shop codex check rates", []);
    assert.deepEqual(h.runs.at(-1)!.argv, ["codex", "--no-daemon", "check rates"]);
    await h.bridge.handleComment(9550, "/close", [], 9551);
    const codexCloseMsg = h.comments.at(-1)!.text;
    assert.match(codexCloseMsg, /codex resume --no-daemon --last/);
    assert.match(codexCloseMsg, /`codex resume --last`/);
    await h.bridge.handleComment(9550, "Also check tests", [], 9552);
    assert.deepEqual(h.runs.at(-1)!.argv, ["codex", "resume", "--no-daemon", "--last", "Also check tests"]);

    // 3. /close on cmd thread -> mentions running a new command
    await h.bridge.handleChannelPost(9600, 82, "#shop !echo hi", []);
    await h.bridge.handleComment(9600, "/close", [], 9601);
    assert.equal(h.reactions.filter((r) => r.messageId === 9600).at(-1)?.emoji, CLOSED_THREAD_REACTION);
    assert.equal(h.channelReactions.filter((r) => r.channelMsgId === 82).at(-1)?.emoji, CLOSED_THREAD_REACTION);
    const cmdCloseMsg = h.comments.at(-1)!.text;
    assert.match(cmdCloseMsg, /новую команду/i);
    assert.doesNotMatch(cmdCloseMsg, /--session/);

    // 4. /close on pending thread -> deletes pending pick, edits prompt_msg_id, posts cancel message, marks thread closed
    h.state.setPending({
      thread_id: 9700,
      channel_msg_id: 83,
      text: "Pending task",
      attachments: [],
      prompt_msg_id: 970,
      created_at: new Date().toISOString(),
    });
    await h.bridge.handleComment(9700, "/close", [], 9701);
    assert.equal(h.state.getPending(9700), undefined);
    assert.ok(h.edits.some((e) => e.id === 970 && /отменён/.test(e.text)));
    assert.match(h.comments.at(-1)!.text, /запуск отменён/);
    assert.equal(h.reactions.filter((r) => r.messageId === 9700).at(-1)?.emoji, CLOSED_THREAD_REACTION);
    assert.equal(h.channelReactions.filter((r) => r.channelMsgId === 83).at(-1)?.emoji, CLOSED_THREAD_REACTION);

    // 5. /close on untracked thread -> 👍 on comment + closed reaction on thread/channel + info message
    await h.bridge.handleComment(9800, "/close", [], 9801, 84);
    assert.ok(h.reactions.some((r) => r.messageId === 9801 && r.emoji === "👍"));
    assert.equal(h.reactions.filter((r) => r.messageId === 9800).at(-1)?.emoji, CLOSED_THREAD_REACTION);
    assert.equal(h.channelReactions.filter((r) => r.channelMsgId === 84).at(-1)?.emoji, CLOSED_THREAD_REACTION);
    assert.equal(h.comments.at(-1)!.text, "ℹ У этого треда нет активного терминала.");
  });

  it("handles pending-thread comments (exact match, multi-match buttons, unknown project) and __home__ picker", async () => {
    const root = tmpDir("herdr-tg-pending-");
    const workdir = path.join(root, "repo");
    const dataDir = path.join(root, "data");
    fs.mkdirSync(workdir, { recursive: true });

    const h = createHarness(workdir, dataDir);
    h.config.projects["pricehub-awg-go"] = { cwd: path.join(workdir, "go"), keywords: ["pricehub"] };
    h.config.projects["pricehub-awg-tools"] = { cwd: path.join(workdir, "tools"), keywords: ["pricehub"] };

    // A project picker from a previous version is still usable.
    h.state.setPending({ thread_id: 9100, channel_msg_id: 60, text: "Check sync status", attachments: [], prompt_msg_id: 90, created_at: new Date().toISOString() });
    assert.ok(h.state.getPending(9100));

    // Unknown comment -> clear reply + 🤔 reaction (never silent!)
    await h.bridge.handleComment(9100, "nonexistent", [], 9101);
    assert.ok(h.reactions.some((r) => r.messageId === 9101 && r.emoji === "🤔"));
    assert.match(h.comments.at(-1)!.text, /не найден/);

    // Multi-match ("pricehub") -> shows filtered buttons
    await h.bridge.handleComment(9100, "pricehub", [], 9102);
    const filteredButtons = h.comments.at(-1)!.buttons!;
    assert.deepEqual(filteredButtons[0].map((b) => b.data), ["pick:9100:pricehub-awg-go", "pick:9100:pricehub-awg-tools"]);

    // Exact single-match ("awg-go") -> launches immediately
    await h.bridge.handleComment(9100, "awg-go", [], 9103);
    assert.equal(h.runs.length, 1);
    assert.equal(h.state.getThread(9100)?.project, "pricehub-awg-go");
    assert.ok(h.reactions.some((r) => r.messageId === 9103 && r.emoji === "⚡"));

    // New uncertain posts show project picker buttons and save pending instead of launching silently in ~
    await h.bridge.handleChannelPost(9200, 61, "Check something global", []);
    assert.equal(h.runs.length, 1);
    assert.ok(h.state.getPending(9200));
    const pickerMsg = h.comments.at(-1)!;
    assert.match(pickerMsg.text, /Не уверен в проекте/);
    assert.deepEqual(pickerMsg.buttons?.flat().map((b) => b.data), [
      "pick:9200:shop",
      "pick:9200:jam",
      "pick:9200:__home__",
    ]);

    // Picking __home__ launches in os.homedir()
    await h.bridge.handleProjectPick(9200, "__home__");
    assert.equal(h.runs.length, 2);
    assert.equal(h.state.getPending(9200), undefined);
    assert.equal(h.state.getThread(9200)?.project, "home");
    assert.equal(h.runs[1].cwd, os.homedir());
  });

  it("supports /cd direct switch and /cd interactive switch buttons with fresh session and preserved initial prompt", async () => {
    const root = tmpDir("herdr-tg-cd-");
    const shopDir = path.join(root, "shop");
    const jamDir = path.join(root, "jam");
    const dataDir = path.join(root, "data");
    fs.mkdirSync(shopDir, { recursive: true });
    fs.mkdirSync(jamDir, { recursive: true });

    const h = createHarness(shopDir, dataDir);
    h.config.projects = {
      shop: { cwd: shopDir, keywords: ["цены"] },
      jam: { cwd: jamDir, keywords: ["canvas"] },
    };

    await h.bridge.handleChannelPost(9300, 70, "Проверь цены и стикеры", ["/tmp/shot.png"]);
    // Ambiguous? Wait - "цены" matches only shop!
    assert.equal(h.runs.length, 1);
    assert.equal(h.runs[0].cwd, shopDir);
    const firstRec = h.state.getThread(9300)!;
    const firstSession = firstRec.session_file;
    assert.equal(firstRec.initial_text, "Проверь цены и стикеры");
    assert.deepEqual(firstRec.initial_attachments, ["/tmp/shot.png"]);

    // Direct /cd jam -> kills t1, launches t2 in jamDir with fresh session & original prompt/attachment
    await h.bridge.handleComment(9300, "/cd jam", [], 9301);
    assert.deepEqual(h.kills, ["t1"]);
    assert.deepEqual(h.rms, ["t1"]);
    assert.equal(h.runs.length, 2);
    assert.equal(h.runs[1].cwd, jamDir);
    const secondRec = h.state.getThread(9300)!;
    assert.equal(secondRec.project, "jam");
    assert.notEqual(secondRec.session_file, firstSession);
    assert.ok(h.runs[1].argv.some((a) => a.includes("Проверь цены и стикеры") && a.includes("/tmp/shot.png")));
    assert.ok(h.reactions.some((r) => r.messageId === 9301 && r.emoji === "⚡"));

    // Interactive /cd without args -> posts switch buttons, then handleProjectSwitch switches to shop
    await h.bridge.handleComment(9300, "/cd", [], 9302);
    const switchMsg = h.comments.at(-1)!;
    assert.deepEqual(switchMsg.buttons?.flat().map((b) => b.data), [
      "switch:9300:shop",
      "switch:9300:jam",
      "switch:9300:__home__",
    ]);
    await h.bridge.handleProjectSwitch(9300, "shop");
    assert.deepEqual(h.kills, ["t1", "t2"]);
    assert.equal(h.runs.length, 3);
    assert.equal(h.runs[2].cwd, shopDir);
    assert.equal(h.state.getThread(9300)?.project, "shop");
  });

  it("keeps per-thread typing alive while working and stops on idle, blocked, pending picker, /stop, /close, cap, and shutdown", async () => {
    const root = tmpDir("herdr-tg-typing-");
    const workdir = path.join(root, "repo");
    const dataDir = path.join(root, "data");
    fs.mkdirSync(workdir, { recursive: true });
    const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

    const h = createHarness(workdir, dataDir, "shop", async () => undefined, {
      typingIntervalMs: 25,
      typingMaxDurationMs: 5000,
    });

    // 1. Channel post -> starts typing + re-fires after status comment -> keeps repeating while working
    await h.bridge.handleChannelPost(9901, 101, "#shop Investigate", []);
    const afterLaunchCount = h.typings.filter((id) => id === 9901).length;
    assert.ok(afterLaunchCount >= 2);
    await sleep(75);
    const whileWorkingCount = h.typings.filter((id) => id === 9901).length;
    assert.ok(whileWorkingCount > afterLaunchCount, `expected typing ticks > ${afterLaunchCount}, got ${whileWorkingCount}`);

    // 2. Terminal goes idle -> typing stops immediately
    const t1 = h.terminals.get("t1")!;
    t1.turn = 1;
    t1.status = { app: "pi", state: "idle" };
    await h.bridge.handleTerminalUpdate("t1", t1);
    const afterIdleCount = h.typings.filter((id) => id === 9901).length;
    await sleep(75);
    assert.equal(h.typings.filter((id) => id === 9901).length, afterIdleCount);

    // 3. Manual working event starts typing without spamming on duplicate working updates
    t1.status = { app: "pi", state: "working", msg: "Thinking" };
    await h.bridge.handleTerminalUpdate("t1", t1);
    const afterWorkingEvent = h.typings.filter((id) => id === 9901).length;
    assert.equal(afterWorkingEvent, afterIdleCount + 1);
    await h.bridge.handleTerminalUpdate("t1", t1);
    await h.bridge.handleTerminalUpdate("t1", t1);
    assert.equal(h.typings.filter((id) => id === 9901).length, afterWorkingEvent);

    // 4. Blocked stops typing; approve button resumes it; /stop stops it
    t1.status = { app: "pi", state: "blocked", kind: "question", msg: "Approve?" };
    await h.bridge.handleTerminalUpdate("t1", t1);
    const afterBlocked = h.typings.filter((id) => id === 9901).length;
    await sleep(70);
    assert.equal(h.typings.filter((id) => id === 9901).length, afterBlocked);

    await h.bridge.handleActionButton(9901, "approve");
    const afterApprove = h.typings.filter((id) => id === 9901).length;
    assert.ok(afterApprove > afterBlocked);
    await sleep(65);
    assert.ok(h.typings.filter((id) => id === 9901).length > afterApprove);

    await h.bridge.handleComment(9901, "/stop", [], 9902);
    const afterStop = h.typings.filter((id) => id === 9901).length;
    await sleep(70);
    assert.equal(h.typings.filter((id) => id === 9901).length, afterStop);

    // 5. Follow-up comment restarts typing, /close stops it
    await h.bridge.handleComment(9901, "Continue", [], 9903);
    const afterFollowup = h.typings.filter((id) => id === 9901).length;
    assert.ok(afterFollowup > afterStop);
    await h.bridge.handleComment(9901, "/close", [], 9904);
    const afterClose = h.typings.filter((id) => id === 9901).length;
    await sleep(70);
    assert.equal(h.typings.filter((id) => id === 9901).length, afterClose);

    // 6. Pending project picker stops typing when uncertain
    const hNoDefault = createHarness(workdir, path.join(root, "data2"), undefined, async () => undefined, {
      typingIntervalMs: 25,
      typingMaxDurationMs: 5000,
    });
    await hNoDefault.bridge.handleChannelPost(9910, 102, "Uncertain global request", []);
    const afterPicker = hNoDefault.typings.filter((id) => id === 9910).length;
    await sleep(70);
    assert.equal(hNoDefault.typings.filter((id) => id === 9910).length, afterPicker);

    // 7. Max duration cap + stopAllTyping stop timers
    const hCapped = createHarness(workdir, path.join(root, "data3"), "shop", async () => undefined, {
      typingIntervalMs: 20,
      typingMaxDurationMs: 55,
    });
    await hCapped.bridge.handleChannelPost(9920, 103, "#shop Cap test", []);
    await sleep(110);
    const afterCap = hCapped.typings.filter((id) => id === 9920).length;
    await sleep(70);
    assert.equal(hCapped.typings.filter((id) => id === 9920).length, afterCap);

    await h.bridge.handleComment(9901, "Wake up", [], 9905);
    h.bridge.stopAllTyping();
    const afterStopAll = h.typings.filter((id) => id === 9901).length;
    await sleep(70);
    assert.equal(h.typings.filter((id) => id === 9901).length, afterStopAll);
  });

  it("createGrammyClient sends message_thread_id in sendChatAction and only falls back on thread-related 400 errors", async () => {
    const calls: Array<{ chatId: number; action: string; extra?: Record<string, unknown> }> = [];
    let nextError: unknown = null;
    const fakeBot = {
      api: {
        async sendChatAction(chatId: number, action: string, extra?: Record<string, unknown>) {
          calls.push({ chatId, action, extra });
          if (nextError) {
            const err = nextError;
            nextError = null;
            throw err;
          }
          return true;
        },
      },
    } as unknown as Bot;

    const tg = createGrammyClient(fakeBot, -1002, -1001);
    await tg.sendTyping!(4321);
    assert.deepEqual(calls, [{ chatId: -1002, action: "typing", extra: { message_thread_id: 4321 } }]);

    // Fallback on 400 thread/topic/forum error
    calls.length = 0;
    nextError = new GrammyError(
      "Call failed",
      { ok: false, error_code: 400, description: "Bad Request: message thread not found" },
      "sendChatAction",
      {},
    );
    await tg.sendTyping!(4321);
    assert.deepEqual(calls, [
      { chatId: -1002, action: "typing", extra: { message_thread_id: 4321 } },
      { chatId: -1002, action: "typing", extra: undefined },
    ]);

    // Non-thread errors should be swallowed without fallback
    calls.length = 0;
    nextError = new GrammyError(
      "Too Many Requests",
      { ok: false, error_code: 429, description: "Too Many Requests: retry after 5" },
      "sendChatAction",
      {},
    );
    await tg.sendTyping!(4321);
    assert.deepEqual(calls, [{ chatId: -1002, action: "typing", extra: { message_thread_id: 4321 } }]);
  });
});
