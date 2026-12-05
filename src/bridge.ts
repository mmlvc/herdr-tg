import path from "node:path";
import { collectNewAgentOsArtifacts, computeScreenDelta, extractPiAssistantDelta, splitTelegramText } from "./output.ts";
import { buildEngineArgv, makeSlug, parsePost } from "./router.ts";
import type { StateStore } from "./state.ts";
import type { AppConfig, HcClient, HcTerminal, InlineButton, ParsedPost, TelegramClient, ThreadRecord } from "./types.ts";

const STATUS_THROTTLE_MS = 3000;

export class HerdrTgBridge {
  private readonly config: AppConfig;
  private readonly state: StateStore;
  private readonly hc: HcClient;
  private readonly tg: TelegramClient;
  private readonly locks = new Map<number, Promise<void>>();

  constructor(config: AppConfig, state: StateStore, hc: HcClient, tg: TelegramClient) {
    this.config = config;
    this.state = state;
    this.hc = hc;
    this.tg = tg;
  }

  private withThreadLock(threadId: number, fn: () => Promise<void>): Promise<void> {
    const prev = this.locks.get(threadId) ?? Promise.resolve();
    const next = prev.catch(() => {}).then(fn);
    this.locks.set(threadId, next);
    void next.finally(() => {
      if (this.locks.get(threadId) === next) this.locks.delete(threadId);
    });
    return next;
  }

  private sessionFilePath(threadId: number, machine?: string): string {
    const dir = machine ? `.herdr-tg/sessions` : path.join(this.config.data_dir, "sessions");
    return (machine ? path.posix.join : path.join)(dir, `tg-${threadId}.jsonl`);
  }

  private async attachIntoTerminal(
    addr: string,
    machine: string | undefined,
    localAttachments: string[],
  ): Promise<string[]> {
    if (localAttachments.length === 0) return [];
    if (!machine) return localAttachments;
    const landed: string[] = [];
    for (const file of localAttachments) {
      const dest = await this.hc.put(addr, file);
      if (dest) landed.push(dest);
    }
    return landed;
  }

  private formatPromptWithAttachments(prompt: string, paths: string[]): string {
    if (paths.length === 0) return prompt;
    const body = prompt.trim() || "Process the attached files.";
    return `${body}\n\nAttached files:\n${paths.map((p) => `- ${p}`).join("\n")}`;
  }

  async handleChannelPost(
    threadId: number,
    channelMsgId: number | undefined,
    text: string,
    localAttachments: string[],
  ): Promise<void> {
    return this.withThreadLock(threadId, async () => {
      if (this.state.getThread(threadId)) return;
      const parsed = parsePost(text, this.config);
      if (!parsed.project) {
        const candidates = parsed.candidates.slice(0, 8);
        const rows: InlineButton[][] = [];
        for (let i = 0; i < candidates.length; i += 2) {
          rows.push(
            candidates.slice(i, i + 2).map((alias) => ({
              text: `#${alias}`,
              data: `pick:${threadId}:${alias}`,
            })),
          );
        }
        const msgId = await this.tg.sendComment(
          threadId,
          "В каком проекте запустить? Выбери ниже:",
          rows,
        );
        this.state.setPending({
          thread_id: threadId,
          channel_msg_id: channelMsgId,
          text,
          attachments: localAttachments,
          prompt_msg_id: msgId,
          created_at: new Date().toISOString(),
        });
        return;
      }
      await this.launchThread(threadId, channelMsgId, parsed.project, parsed, localAttachments);
    });
  }

  async handleProjectPick(threadId: number, projectAlias: string): Promise<void> {
    return this.withThreadLock(threadId, async () => {
      const pending = this.state.getPending(threadId);
      if (!pending || !this.config.projects[projectAlias]) return;
      this.state.deletePending(threadId);
      const parsed = parsePost(`#${projectAlias} ${pending.text}`.trim(), this.config);
      await this.launchThread(
        threadId,
        pending.channel_msg_id,
        projectAlias,
        parsed,
        pending.attachments,
        pending.prompt_msg_id,
      );
    });
  }

  private async launchThread(
    threadId: number,
    channelMsgId: number | undefined,
    projectAlias: string,
    parsed: ParsedPost,
    localAttachments: string[],
    reuseStatusMsgId?: number,
  ): Promise<void> {
    const project = this.config.projects[projectAlias];
    const slug = makeSlug(parsed.prompt || parsed.raw_text);
    const termName = `${slug}-${threadId}`;
    const sessionFile = parsed.engine === "pi" ? this.sessionFilePath(threadId, project.machine) : undefined;
    if (sessionFile) {
      await this.hc.ensureDir(
        (project.machine ? path.posix.dirname : path.dirname)(sessionFile),
        project.machine,
      );
    }

    // For local machines, paths in data_dir/downloads/ are already readable by the terminal.
    // For remote machines, start interactive first, put files via hc put, then send prompt.
    const needsRemotePut = Boolean(project.machine && localAttachments.length > 0 && parsed.engine !== "cmd");
    const localPrompt = needsRemotePut
      ? ""
      : this.formatPromptWithAttachments(parsed.prompt, localAttachments);

    const argv = buildEngineArgv(parsed.engine, localPrompt, {
      sessionFile,
      name: termName,
      project,
      config: this.config,
      resume: false,
    });

    const term = await this.hc.runBg({
      name: termName,
      cwd: project.cwd,
      machine: project.machine,
      labels: {
        herdr_tg: "1",
        tg_thread: String(threadId),
        herdr_tg_project: projectAlias,
      },
      argv,
    });

    if (needsRemotePut) {
      const landed = await this.attachIntoTerminal(term.address, project.machine, localAttachments);
      await this.hc.send(term.address, this.formatPromptWithAttachments(parsed.prompt, landed));
    }

    const statusLine = `▶ Запущен в Herdr: \`${term.address}\` (\`${parsed.engine}\` · \`${projectAlias}\`)`;
    let statusMsgId = reuseStatusMsgId;
    if (statusMsgId) {
      await this.tg.editComment(statusMsgId, statusLine);
    } else {
      statusMsgId = await this.tg.sendComment(threadId, statusLine);
    }

    const now = new Date().toISOString();
    this.state.upsertThread({
      thread_id: threadId,
      channel_msg_id: channelMsgId,
      terminal_addr: term.address,
      terminal_name: termName,
      project: projectAlias,
      machine: project.machine,
      cwd: project.cwd,
      engine: parsed.engine,
      session_file: sessionFile,
      last_turn: term.turn ?? 0,
      last_status: term.status?.state ?? "working",
      last_jsonl_offset: 0,
      status_msg_id: statusMsgId,
      status_updated_ms: Date.now(),
      created_at: now,
      updated_at: now,
    });
  }

  async handleComment(threadId: number, text: string, localAttachments: string[]): Promise<void> {
    return this.withThreadLock(threadId, async () => {
      const rec = this.state.getThread(threadId);
      if (!rec) return;

      const trimmed = text.trim();
      if (/^\/stop\b/i.test(trimmed)) {
        await this.hc.interrupt(rec.terminal_addr);
        await this.tg.sendComment(threadId, "⏹ Остановлен текущий ход (`interrupt`).");
        return;
      }
      if (/^\/kill\b/i.test(trimmed)) {
        await this.hc.kill(rec.terminal_addr);
        rec.last_status = "finished";
        this.state.upsertThread(rec);
        await this.tg.sendComment(threadId, "✖ Терминал закрыт.");
        return;
      }
      if (/^\/screen\b/i.test(trimmed)) {
        const screen = await this.hc.read(rec.terminal_addr, 40);
        const clipped = screen.trim().slice(-3500) || "(пустой экран)";
        await this.tg.sendComment(threadId, `\`\`\`\n${clipped}\n\`\`\``);
        return;
      }

      const live = await this.hc.get(rec.terminal_addr);
      if (!live || live.state === "finished") {
        const project = this.config.projects[rec.project];
        if (!project) {
          await this.tg.sendComment(threadId, `⚠ Проект \`${rec.project}\` больше не найден в config.yaml.`);
          return;
        }
        const newName = `${makeSlug(rec.terminal_name)}-${threadId}-${Date.now().toString(36).slice(-3)}`;
        const needsRemotePut = Boolean(rec.machine && localAttachments.length > 0 && rec.engine !== "cmd");
        const argv = buildEngineArgv(rec.engine, needsRemotePut ? "" : this.formatPromptWithAttachments(trimmed, localAttachments), {
          sessionFile: rec.session_file,
          name: newName,
          project,
          config: this.config,
          resume: true,
        });
        const respawned = await this.hc.runBg({
          name: newName,
          cwd: rec.cwd,
          machine: rec.machine,
          labels: {
            herdr_tg: "1",
            tg_thread: String(threadId),
            herdr_tg_project: rec.project,
          },
          argv,
        });
        rec.terminal_addr = respawned.address;
        rec.terminal_name = newName;
        rec.last_turn = respawned.turn ?? 0;
        rec.last_status = respawned.status?.state ?? "working";
        this.state.upsertThread(rec);
        if (needsRemotePut) {
          const landed = await this.attachIntoTerminal(respawned.address, rec.machine, localAttachments);
          await this.hc.send(respawned.address, this.formatPromptWithAttachments(trimmed, landed));
        }
        await this.tg.sendComment(threadId, `↻ Возобновлён терминал в Herdr: \`${respawned.address}\``);
        return;
      }

      const landed = await this.attachIntoTerminal(rec.terminal_addr, rec.machine, localAttachments);
      const payload = this.formatPromptWithAttachments(trimmed, landed);
      if (payload) {
        await this.hc.send(rec.terminal_addr, payload);
      }
    });
  }

  async handleActionButton(threadId: number, action: "approve" | "stop"): Promise<void> {
    return this.withThreadLock(threadId, async () => {
      const rec = this.state.getThread(threadId);
      if (!rec) return;
      if (action === "approve") {
        await this.hc.send(rec.terminal_addr, "/approve", true);
        await this.tg.sendComment(threadId, "✅ Отправлено `/approve`.");
      } else {
        await this.hc.interrupt(rec.terminal_addr);
        await this.tg.sendComment(threadId, "⏹ Отправлен `interrupt`.");
      }
    });
  }

  async handleTerminalUpdate(addr: string, snapshot?: HcTerminal): Promise<void> {
    const byAddr = this.state.findByAddress(addr);
    const labelThread = snapshot?.labels?.tg_thread ? Number(snapshot.labels.tg_thread) : undefined;
    const rec = byAddr ?? (labelThread ? this.state.getThread(labelThread) : undefined);
    if (!rec) return;

    return this.withThreadLock(rec.thread_id, async () => {
      const current = this.state.getThread(rec.thread_id);
      if (!current || current.terminal_addr !== addr) return;

      const term = snapshot ?? (await this.hc.get(addr));
      if (!term) return;

      const statusState = term.state === "finished" ? "finished" : (term.status?.state ?? "idle");
      const nowMs = Date.now();

      // 1. Live working status updates (throttled)
      if (term.state === "live" && statusState === "working" && current.status_msg_id) {
        if (!current.status_updated_ms || nowMs - current.status_updated_ms >= STATUS_THROTTLE_MS) {
          const pct = typeof term.status?.progress === "number" ? ` (${term.status.progress}%)` : "";
          const label = term.status?.msg ? `: ${term.status.msg}` : "";
          current.status_updated_ms = nowMs;
          await this.tg.editComment(current.status_msg_id, `⏳ Работает \`${current.terminal_addr}\`${label}${pct}`).catch(() => {});
        }
      }

      // 2. Blocked / Approval alert
      if (term.state === "live" && statusState === "blocked" && current.last_status !== "blocked") {
        const msg = term.status?.msg || term.status?.kind || "Ожидает подтверждения";
        const needsButtons = term.status?.kind === "question" || /approv|gate|confirm/i.test(msg);
        await this.tg.sendComment(
          current.thread_id,
          `⏸ Требует внимания: ${msg}`,
          needsButtons
            ? [[
                { text: "✅ Approve", data: `act:${current.thread_id}:approve` },
                { text: "⏹ Stop", data: `act:${current.thread_id}:stop` },
              ]]
            : undefined,
        );
      }

      // 3. Turn completed or terminal exited -> mirror assistant reply & agent-os artifacts ONLY (never user text)
      const turnIncremented = typeof term.turn === "number" && term.turn > current.last_turn;
      const justExited = term.state === "finished" && current.last_status !== "finished";

      if (turnIncremented || justExited) {
        if (current.engine === "pi" && current.session_file) {
          const jsonl = await this.hc.readFileText(current.session_file, current.machine);
          if (jsonl) {
            const delta = extractPiAssistantDelta(jsonl, current.last_jsonl_offset);
            current.last_jsonl_offset = delta.nextOffset;
            for (const reply of delta.replies) {
              for (const chunk of splitTelegramText(reply)) {
                await this.tg.sendComment(current.thread_id, chunk);
              }
            }
          }
        } else {
          const screen = await this.hc.read(addr, 120).catch(() => "");
          const delta = computeScreenDelta(current.last_screen_text, screen);
          if (screen) current.last_screen_text = screen;
          if (delta) {
            for (const chunk of splitTelegramText(delta)) {
              await this.tg.sendComment(current.thread_id, chunk);
            }
          }
        }

        const arts = await collectNewAgentOsArtifacts(this.hc, current.cwd, current.machine, current.last_run_id);
        if (arts.runId) {
          current.last_run_id = arts.runId;
          if (arts.screenshots.length > 0) {
            await this.tg.sendPhotos(current.thread_id, arts.screenshots, arts.prUrl ? `PR: ${arts.prUrl}` : undefined);
          } else if (arts.prUrl) {
            await this.tg.sendComment(current.thread_id, `🔗 PR: ${arts.prUrl}`);
          }
        }

        if (current.status_msg_id) {
          const doneLabel = term.state === "finished"
            ? `■ Завершён \`${current.terminal_addr}\` (exit ${term.exit_code ?? 0})`
            : `✓ Готово \`${current.terminal_addr}\` (ход #${term.turn ?? current.last_turn})`;
          current.status_updated_ms = nowMs;
          await this.tg.editComment(current.status_msg_id, doneLabel).catch(() => {});
        }
      }

      if (typeof term.turn === "number" && term.turn > current.last_turn) {
        current.last_turn = term.turn;
      }
      current.last_status = statusState;
      this.state.upsertThread(current);
    });
  }

  async reconcileStartup(): Promise<void> {
    for (const rec of this.state.allThreads()) {
      if (rec.last_status !== "finished") {
        await this.handleTerminalUpdate(rec.terminal_addr).catch(() => {});
      }
    }
  }
}
