import crypto from "node:crypto";
import os from "node:os";
import path from "node:path";
import { resolveHomePath } from "./config.ts";
import { collectNewAgentOsArtifacts, computeScreenDelta, extractPiAssistantDelta, splitTelegramText } from "./output.ts";
import { buildEngineArgv, makeSlug, parsePost } from "./router.ts";
import type { StateStore } from "./state.ts";
import type { AppConfig, HcClient, HcTerminal, InlineButton, ParsedPost, ProjectConfig, TelegramClient } from "./types.ts";

const STATUS_THROTTLE_MS = 3000;
const HOME_ALIAS = "__home__";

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

  private buildTerminalLabels(threadId: number, projectAlias: string, project?: ProjectConfig): Record<string, string> {
    const labels: Record<string, string> = {
      herdr_tg: "1",
      tg_thread: String(threadId),
      herdr_tg_project: projectAlias,
    };
    const rawSpace = project?.herdr_space !== undefined ? project.herdr_space : this.config.herdr_space;
    const spaceId = rawSpace?.trim();
    if (spaceId) {
      labels["herdr.space"] = spaceId;
      labels["herdr.tab"] = `tb${crypto.randomBytes(16).toString("hex")}`;
    }
    return labels;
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

  private buildProjectButtons(threadId: number, aliases: string[]): InlineButton[][] {
    const candidates = aliases.slice(0, 12);
    const rows: InlineButton[][] = [];
    for (let i = 0; i < candidates.length; i += 2) {
      rows.push(
        candidates.slice(i, i + 2).map((alias) => ({
          text: `#${alias}`,
          data: `pick:${threadId}:${alias}`,
        })),
      );
    }
    rows.push([{ text: "🏠 ~ (home)", data: `pick:${threadId}:${HOME_ALIAS}` }]);
    return rows;
  }

  private matchProjectsByQuery(query: string): string[] {
    const q = query.trim().toLowerCase();
    if (!q) return [];
    const matches: string[] = [];
    for (const [alias, proj] of Object.entries(this.config.projects)) {
      if (alias.toLowerCase().includes(q) || (proj.keywords ?? []).some((k) => k.toLowerCase().includes(q))) {
        matches.push(alias);
      }
    }
    return matches;
  }

  async handleChannelPost(
    threadId: number,
    channelMsgId: number | undefined,
    text: string,
    localAttachments: string[],
  ): Promise<void> {
    return this.withThreadLock(threadId, async () => {
      if (this.state.getThread(threadId)) return;
      await this.tg.react?.(threadId, "👀");
      await this.tg.sendTyping?.(threadId);

      const parsed = parsePost(text, this.config);
      if (!parsed.project) {
        const msgId = await this.tg.sendComment(
          threadId,
          "В каком проекте запустить? Выбери кнопкой или ответь названием/путём:",
          this.buildProjectButtons(threadId, parsed.candidates),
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
      await this.launchThread(threadId, channelMsgId, parsed.project, this.config.projects[parsed.project], parsed, localAttachments);
    });
  }

  async handleProjectPick(threadId: number, projectAlias: string): Promise<void> {
    return this.withThreadLock(threadId, async () => {
      const pending = this.state.getPending(threadId);
      if (!pending) return;
      if (projectAlias === HOME_ALIAS) {
        this.state.deletePending(threadId);
        const parsed = parsePost(pending.text, this.config);
        await this.launchThread(
          threadId,
          pending.channel_msg_id,
          "home",
          { cwd: os.homedir() },
          parsed,
          pending.attachments,
          pending.prompt_msg_id,
        );
        return;
      }
      const proj = this.config.projects[projectAlias];
      if (!proj) return;
      this.state.deletePending(threadId);
      const parsed = parsePost(`#${projectAlias} ${pending.text}`.trim(), this.config);
      await this.launchThread(
        threadId,
        pending.channel_msg_id,
        projectAlias,
        proj,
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
    project: ProjectConfig,
    parsed: ParsedPost,
    localAttachments: string[],
    reuseStatusMsgId?: number,
  ): Promise<void> {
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
      labels: this.buildTerminalLabels(threadId, projectAlias, project),
      argv,
    });

    if (needsRemotePut) {
      const landed = await this.attachIntoTerminal(term.address, project.machine, localAttachments);
      await this.hc.send(term.address, this.formatPromptWithAttachments(parsed.prompt, landed));
    }

    await this.tg.react?.(threadId, "⚡");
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
      last_user_msg_id: threadId,
      created_at: now,
      updated_at: now,
    });
  }

  async handleComment(
    threadId: number,
    text: string,
    localAttachments: string[],
    commentMsgId?: number,
  ): Promise<void> {
    return this.withThreadLock(threadId, async () => {
      if (commentMsgId) await this.tg.react?.(commentMsgId, "👀");
      await this.tg.sendTyping?.(threadId);

      const trimmed = text.trim();
      const rec = this.state.getThread(threadId);
      if (!rec) {
        const pending = this.state.getPending(threadId);
        if (!pending) {
          if (commentMsgId) await this.tg.react?.(commentMsgId, "🤔");
          await this.tg.sendComment(threadId, "⚠ У этого поста нет активного терминала. Создай новый пост в канале.");
          return;
        }

        if (/^(\/|~\/)/.test(trimmed)) {
          const customPath = trimmed.split(/\s+/)[0];
          const customCwd = path.resolve(resolveHomePath(customPath));
          this.state.deletePending(threadId);
          const parsed = parsePost(pending.text, this.config);
          await this.launchThread(
            threadId,
            pending.channel_msg_id,
            path.basename(customCwd) || "custom",
            { cwd: customCwd },
            parsed,
            [...pending.attachments, ...localAttachments],
            pending.prompt_msg_id,
          );
          if (commentMsgId) await this.tg.react?.(commentMsgId, "⚡");
          return;
        }

        const matches = this.matchProjectsByQuery(trimmed);
        if (matches.length === 1) {
          const chosen = matches[0];
          this.state.deletePending(threadId);
          const parsed = parsePost(`#${chosen} ${pending.text}`.trim(), this.config);
          await this.launchThread(
            threadId,
            pending.channel_msg_id,
            chosen,
            this.config.projects[chosen],
            parsed,
            [...pending.attachments, ...localAttachments],
            pending.prompt_msg_id,
          );
          if (commentMsgId) await this.tg.react?.(commentMsgId, "⚡");
          return;
        }

        if (matches.length > 1) {
          await this.tg.sendComment(
            threadId,
            `Найдено несколько проектов по «${trimmed}» — выбери нужный:`,
            this.buildProjectButtons(threadId, matches),
          );
          return;
        }

        if (commentMsgId) await this.tg.react?.(commentMsgId, "🤔");
        await this.tg.sendComment(
          threadId,
          `Этот пост ещё ждёт выбора проекта («${trimmed || "?"}» не найден в config.yaml). Выбери проект кнопкой ниже или укажи путь (например \`~/src/...\`):`,
          this.buildProjectButtons(threadId, Object.keys(this.config.projects)),
        );
        return;
      }

      if (/^\/stop\b/i.test(trimmed)) {
        await this.hc.interrupt(rec.terminal_addr);
        if (commentMsgId) await this.tg.react?.(commentMsgId, "⚡");
        await this.tg.sendComment(threadId, "⏹ Остановлен текущий ход (`interrupt`).");
        return;
      }
      if (/^\/kill\b/i.test(trimmed)) {
        await this.hc.kill(rec.terminal_addr);
        rec.last_status = "finished";
        this.state.upsertThread(rec);
        if (commentMsgId) await this.tg.react?.(commentMsgId, "👍");
        await this.tg.sendComment(threadId, "✖ Терминал закрыт.");
        return;
      }
      if (/^\/screen\b/i.test(trimmed)) {
        const screen = await this.hc.read(rec.terminal_addr, 40);
        const clipped = screen.trim().slice(-3500) || "(пустой экран)";
        if (commentMsgId) await this.tg.react?.(commentMsgId, "👍");
        await this.tg.sendComment(threadId, `\`\`\`\n${clipped}\n\`\`\``);
        return;
      }

      const live = await this.hc.get(rec.terminal_addr);
      if (!live || live.state === "finished") {
        const project: ProjectConfig = this.config.projects[rec.project] ?? { cwd: rec.cwd, machine: rec.machine };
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
          labels: this.buildTerminalLabels(threadId, rec.project, project),
          argv,
        });
        rec.terminal_addr = respawned.address;
        rec.terminal_name = newName;
        rec.last_turn = respawned.turn ?? 0;
        rec.last_status = respawned.status?.state ?? "working";
        if (commentMsgId) rec.last_user_msg_id = commentMsgId;
        this.state.upsertThread(rec);
        if (needsRemotePut) {
          const landed = await this.attachIntoTerminal(respawned.address, rec.machine, localAttachments);
          await this.hc.send(respawned.address, this.formatPromptWithAttachments(trimmed, landed));
        }
        if (commentMsgId) await this.tg.react?.(commentMsgId, "⚡");
        await this.tg.sendComment(threadId, `↻ Возобновлён терминал в Herdr: \`${respawned.address}\``);
        return;
      }

      const landed = await this.attachIntoTerminal(rec.terminal_addr, rec.machine, localAttachments);
      const payload = this.formatPromptWithAttachments(trimmed, landed);
      if (payload) {
        await this.hc.send(rec.terminal_addr, payload);
        if (commentMsgId) {
          rec.last_user_msg_id = commentMsgId;
          this.state.upsertThread(rec);
          await this.tg.react?.(commentMsgId, "⚡");
        }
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

        await this.tg.react?.(current.last_user_msg_id ?? current.thread_id, "👍");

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
