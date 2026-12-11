import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { resolveHomePath } from "./config.ts";
import { collectNewAgentOsArtifacts, computeScreenDelta, extractPiAssistantDelta, splitTelegramText } from "./output.ts";
import { chooseProjectFromContext, type ChooseProject } from "./project-context.ts";
import { buildEngineArgv, makeSlug, parsePost } from "./router.ts";
import type { StateStore } from "./state.ts";
import type { AppConfig, HcClient, HcTerminal, InlineButton, ParsedPost, ProjectConfig, TelegramClient, ThreadRecord } from "./types.ts";

const STATUS_THROTTLE_MS = 3000;
const TYPING_INTERVAL_MS = 4000;
const TYPING_MAX_DURATION_MS = 30 * 60 * 1000;
const HOME_ALIAS = "__home__";
export const CLOSED_THREAD_REACTION = "😴";

export interface HerdrTgBridgeOptions {
  typingIntervalMs?: number;
  typingMaxDurationMs?: number;
}

function shellQuoteIfNeeded(value: string): string {
  if (/^[A-Za-z0-9_./~:-]+$/.test(value)) return value;
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

export class HerdrTgBridge {
  private readonly config: AppConfig;
  private readonly state: StateStore;
  private readonly hc: HcClient;
  private readonly tg: TelegramClient;
  private readonly chooseProject: ChooseProject;
  private readonly locks = new Map<number, Promise<void>>();
  private readonly typingTimers = new Map<number, { timer: NodeJS.Timeout; startedAt: number; inFlight: boolean }>();
  private readonly typingIntervalMs: number;
  private readonly typingMaxDurationMs: number;

  constructor(config: AppConfig, state: StateStore, hc: HcClient, tg: TelegramClient,
    chooseProject: ChooseProject = chooseProjectFromContext,
    opts: HerdrTgBridgeOptions = {},
  ) {
    this.config = config;
    this.state = state;
    this.hc = hc;
    this.tg = tg;
    this.chooseProject = chooseProject;
    this.typingIntervalMs = opts.typingIntervalMs ?? TYPING_INTERVAL_MS;
    this.typingMaxDurationMs = opts.typingMaxDurationMs ?? TYPING_MAX_DURATION_MS;
  }

  private fireTyping(threadId: number, entry: { timer: NodeJS.Timeout; startedAt: number; inFlight: boolean }): void {
    if (Date.now() - entry.startedAt >= this.typingMaxDurationMs) {
      this.stopTyping(threadId);
      return;
    }
    if (entry.inFlight) return;
    entry.inFlight = true;
    void Promise.resolve(this.tg.sendTyping?.(threadId))
      .catch(() => {})
      .finally(() => {
        entry.inFlight = false;
      });
  }

  private startTyping(threadId: number, opts?: { forceNow?: boolean }): void {
    if (!this.tg.sendTyping) return;
    const existing = this.typingTimers.get(threadId);
    if (existing) {
      existing.startedAt = Date.now();
      if (opts?.forceNow) this.fireTyping(threadId, existing);
      return;
    }
    const entry = {
      timer: undefined as unknown as NodeJS.Timeout,
      startedAt: Date.now(),
      inFlight: false,
    };
    entry.timer = setInterval(() => this.fireTyping(threadId, entry), this.typingIntervalMs);
    entry.timer.unref?.();
    this.typingTimers.set(threadId, entry);
    this.fireTyping(threadId, entry);
  }

  private stopTyping(threadId: number): void {
    const entry = this.typingTimers.get(threadId);
    if (!entry) return;
    clearInterval(entry.timer);
    this.typingTimers.delete(threadId);
  }

  stopAllTyping(): void {
    for (const entry of this.typingTimers.values()) {
      clearInterval(entry.timer);
    }
    this.typingTimers.clear();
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

  private async reactThread(threadId: number, channelMsgId: number | undefined, emoji: string): Promise<void> {
    await this.tg.react?.(threadId, emoji);
    if (channelMsgId !== undefined) {
      await this.tg.reactChannel?.(channelMsgId, emoji);
    }
  }

  private sessionFilePath(threadId: number, machine?: string, suffix?: string): string {
    const dir = machine ? `.herdr-tg/sessions` : path.join(this.config.data_dir, "sessions");
    const name = suffix ? `tg-${threadId}-${suffix}.jsonl` : `tg-${threadId}.jsonl`;
    return (machine ? path.posix.join : path.join)(dir, name);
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

  private existingProjectAliases(): string[] {
    const existing = Object.entries(this.config.projects)
      .filter(([, p]) => Boolean(p.machine) || fs.existsSync(p.cwd))
      .map(([alias]) => alias);
    return existing.length > 0 ? existing : Object.keys(this.config.projects);
  }

  private buildProjectButtons(threadId: number, aliases: string[], action: "pick" | "switch" = "pick"): InlineButton[][] {
    const candidates = aliases.slice(0, 12);
    const rows: InlineButton[][] = [];
    for (let i = 0; i < candidates.length; i += 2) {
      rows.push(
        candidates.slice(i, i + 2).map((alias) => ({
          text: `#${alias}`,
          data: `${action}:${threadId}:${alias}`,
        })),
      );
    }
    rows.push([{ text: "🏠 ~ (home)", data: `${action}:${threadId}:${HOME_ALIAS}` }]);
    return rows;
  }

  private matchProjectsByQuery(query: string): string[] {
    const q = query.trim().toLowerCase();
    if (!q) return [];
    const exact = Object.keys(this.config.projects).find((alias) => alias.toLowerCase() === q);
    if (exact) return [exact];
    const matches: string[] = [];
    for (const [alias, proj] of Object.entries(this.config.projects)) {
      if (alias.toLowerCase().includes(q) || (proj.keywords ?? []).some((k) => k.toLowerCase().includes(q))) {
        matches.push(alias);
      }
    }
    return matches;
  }

  private async closeTerminal(addr: string): Promise<void> {
    const live = await this.hc.get(addr).catch(() => null);
    if (!live) return;
    if (live.state !== "finished") {
      await this.hc.kill(addr).catch(() => {});
    }
    try {
      await this.hc.rm(addr);
    } catch {
      await new Promise((r) => setTimeout(r, 300));
      await this.hc.rm(addr).catch(() => {});
    }
  }

  private formatClosedMessage(rec: ThreadRecord): string {
    const machineHint = rec.machine ? ` (на \`${rec.machine}\`)` : "";
    const header = `✖ Тред закрыт, терминал \`${rec.terminal_addr}\` завершён.`;
    const cwdArg = shellQuoteIfNeeded(rec.cwd);
    if (rec.engine === "pi") {
      const cliCmd = rec.session_file
        ? `cd ${cwdArg} && pi --session ${shellQuoteIfNeeded(rec.session_file)}`
        : `cd ${cwdArg} && pi`;
      return [
        header,
        "",
        "Как продолжить, если понадобится:",
        "- В Telegram: просто напиши сообщение в этот тред — терминал автоматически поднимется с тем же контекстом.",
        `- В терминале${machineHint}: \`${cliCmd}\``,
      ].join("\n");
    }
    if (rec.engine === "agy" || rec.engine === "claude") {
      const cliCmd = `cd ${cwdArg} && ${rec.engine} -c`;
      return [
        header,
        "",
        "Как продолжить, если понадобится:",
        "- В Telegram: просто напиши сообщение в этот тред — терминал автоматически поднимется с `-c`.",
        `- В терминале${machineHint}: \`${cliCmd}\``,
      ].join("\n");
    }
    if (rec.engine === "codex") {
      const cliCmd = `cd ${cwdArg} && codex resume --no-daemon --last`;
      return [
        header,
        "",
        "Как продолжить, если понадобится:",
        "- В Telegram: просто напиши сообщение в этот тред — терминал автоматически поднимется с `codex resume --last`.",
        `- В терминале${machineHint}: \`${cliCmd}\``,
      ].join("\n");
    }
    return [
      header,
      "",
      `Чтобы продолжить, просто напиши новую команду в этот тред — откроется новый терминал в \`${rec.cwd}\`.`,
    ].join("\n");
  }

  async handleChannelPost(
    threadId: number,
    channelMsgId: number | undefined,
    text: string,
    localAttachments: string[],
  ): Promise<void> {
    return this.withThreadLock(threadId, async () => {
      if (this.state.getThread(threadId)) return;
      this.startTyping(threadId);
      try {
        // Keep the explicit and unambiguous routes fast. Consult Pi before applying the fallback.
        let parsed = parsePost(text, { ...this.config, default_project: undefined });
        let alias = parsed.project;
        let project = alias ? this.config.projects[alias] : undefined;
        if (!project && parsed.engine !== "cmd") {
          const choice = await this.chooseProject(text, this.config.projects).catch(() => undefined);
          if (choice) {
            alias = choice.alias;
            project = choice.project;
          }
        }
        alias ??= this.config.default_project;
        project ??= alias ? this.config.projects[alias] : undefined;
        if (!project && parsed.engine !== "cmd") {
          this.stopTyping(threadId);
          const promptMsgId = await this.tg.sendComment(
            threadId,
            "🤔 Не уверен в проекте — выбери, где запустить (или напиши название/путь):",
            this.buildProjectButtons(threadId, this.existingProjectAliases()),
          );
          this.state.setPending({
            thread_id: threadId,
            channel_msg_id: channelMsgId,
            text,
            attachments: localAttachments,
            prompt_msg_id: promptMsgId,
            created_at: new Date().toISOString(),
          });
          return;
        }
        if (!parsed.project && alias && project) {
          // Reparse with the selected project's engine while preserving explicit prefixes and tags.
          parsed = parsePost(text, { ...this.config, default_project: alias, projects: { [alias]: project } });
        }
        const pending = this.state.getPending(threadId);
        await this.launchThread(threadId, channelMsgId, alias ?? HOME_ALIAS, project ?? { cwd: os.homedir() }, parsed, localAttachments, pending?.prompt_msg_id);
        if (pending) this.state.deletePending(threadId);
      } catch (err) {
        this.stopTyping(threadId);
        throw err;
      }
    });
  }

  async handleProjectPick(threadId: number, projectAlias: string): Promise<void> {
    return this.withThreadLock(threadId, async () => {
      const pending = this.state.getPending(threadId);
      if (!pending) return;
      if (projectAlias === HOME_ALIAS) {
        this.state.deletePending(threadId);
        const parsed = parsePost(pending.text, this.config);
        this.startTyping(threadId);
        try {
          await this.launchThread(
            threadId,
            pending.channel_msg_id,
            "home",
            { cwd: os.homedir() },
            parsed,
            pending.attachments,
            pending.prompt_msg_id,
          );
        } catch (err) {
          this.stopTyping(threadId);
          throw err;
        }
        return;
      }
      const proj = this.config.projects[projectAlias];
      if (!proj) return;
      this.state.deletePending(threadId);
      const parsed = parsePost(`#${projectAlias} ${pending.text}`.trim(), this.config);
      parsed.raw_text = pending.text;
      this.startTyping(threadId);
      try {
        await this.launchThread(
          threadId,
          pending.channel_msg_id,
          projectAlias,
          proj,
          parsed,
          pending.attachments,
          pending.prompt_msg_id,
        );
      } catch (err) {
        this.stopTyping(threadId);
        throw err;
      }
    });
  }

  async handleProjectSwitch(threadId: number, projectAlias: string): Promise<void> {
    return this.withThreadLock(threadId, async () => {
      const rec = this.state.getThread(threadId);
      if (!rec) return;
      if (projectAlias === HOME_ALIAS) {
        await this.switchThreadToProject(rec, "home", { cwd: os.homedir() });
        return;
      }
      const proj = this.config.projects[projectAlias];
      if (!proj) return;
      await this.switchThreadToProject(rec, projectAlias, proj);
    });
  }

  private async switchThreadToProject(
    rec: ThreadRecord,
    alias: string,
    project: ProjectConfig,
    commentMsgId?: number,
  ): Promise<void> {
    if (rec.last_status !== "finished") {
      await this.closeTerminal(rec.terminal_addr);
    }
    if (rec.status_msg_id) {
      await this.tg.editComment(
        rec.status_msg_id,
        `↪ Переключён на \`${project.cwd}\` (старый \`${rec.terminal_addr}\` закрыт)`,
      ).catch(() => {});
    }
    const rawInitial = rec.initial_text ?? "";
    const cleanBase = rawInitial
      .replace(/(^|\s)#([A-Za-z0-9_-]+)(?=\s|$|[,.:;!?])/g, (full, lead: string, tag: string) =>
        Object.keys(this.config.projects).some((a) => a.toLowerCase() === tag.toLowerCase()) ? (lead ? " " : "") : full,
      )
      .trim();
    const parsed = Object.hasOwn(this.config.projects, alias)
      ? parsePost(`#${alias} ${cleanBase}`.trim(), this.config)
      : parsePost(cleanBase, { ...this.config, default_project: undefined, projects: { [alias]: project } });
    parsed.raw_text = cleanBase;

    const freshSession = parsed.engine === "pi"
      ? this.sessionFilePath(rec.thread_id, project.machine, Date.now().toString(36))
      : undefined;

    this.startTyping(rec.thread_id);
    try {
      await this.launchThread(
        rec.thread_id,
        rec.channel_msg_id,
        alias,
        project,
        parsed,
        rec.initial_attachments ?? [],
        undefined,
        freshSession,
      );
    } catch (err) {
      this.stopTyping(rec.thread_id);
      throw err;
    }
    if (commentMsgId) await this.tg.react?.(commentMsgId, "⚡");
  }

  private async launchThread(
    threadId: number,
    channelMsgId: number | undefined,
    projectAlias: string,
    project: ProjectConfig,
    parsed: ParsedPost,
    localAttachments: string[],
    reuseStatusMsgId?: number,
    sessionFileOverride?: string,
  ): Promise<void> {
    const slug = makeSlug(parsed.prompt || parsed.raw_text);
    const termName = `${slug}-${threadId}`;
    const sessionFile = parsed.engine === "pi"
      ? (sessionFileOverride ?? this.sessionFilePath(threadId, project.machine))
      : undefined;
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

    await this.reactThread(threadId, channelMsgId, "⚡");
    const statusLine = `▶ Запущен в Herdr: \`${term.address}\` (\`${parsed.engine}\` · \`${project.cwd}\`)`;
    let statusMsgId = reuseStatusMsgId;
    if (statusMsgId) {
      await this.tg.editComment(statusMsgId, statusLine);
    } else {
      statusMsgId = await this.tg.sendComment(threadId, statusLine);
    }

    const initialStatus = term.state === "finished" ? "finished" : (term.status?.state ?? "working");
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
      last_status: initialStatus,
      last_jsonl_offset: 0,
      status_msg_id: statusMsgId,
      status_updated_ms: Date.now(),
      last_user_msg_id: threadId,
      initial_text: parsed.raw_text,
      initial_attachments: localAttachments,
      created_at: now,
      updated_at: now,
    });
    if (term.state !== "finished" && initialStatus === "working") {
      this.startTyping(threadId, { forceNow: true });
    } else {
      this.stopTyping(threadId);
    }
  }

  async handleComment(
    threadId: number,
    text: string,
    localAttachments: string[],
    commentMsgId?: number,
    channelMsgId?: number,
  ): Promise<void> {
    return this.withThreadLock(threadId, async () => {
      const trimmed = text.trim();
      const rec = this.state.getThread(threadId);
      const isCloseCmd = /^\/(?:close|kill)(?:@\S+)?(?:\s|$)/i.test(trimmed);
      if (!rec) {
        const pending = this.state.getPending(threadId);
        if (isCloseCmd) {
          this.stopTyping(threadId);
          if (pending) {
            this.state.deletePending(threadId);
            if (pending.prompt_msg_id) {
              await this.tg.editComment(pending.prompt_msg_id, "✖ Тред закрыт (запуск отменён).").catch(() => {});
            }
            if (commentMsgId) await this.tg.react?.(commentMsgId, "👍");
            await this.reactThread(threadId, pending.channel_msg_id ?? channelMsgId, CLOSED_THREAD_REACTION);
            await this.tg.sendComment(
              threadId,
              "✖ Тред закрыт, запуск отменён.\n\nЧтобы начать заново, напиши новый пост в канал.",
            );
            return;
          }
          if (commentMsgId) await this.tg.react?.(commentMsgId, "👍");
          await this.reactThread(threadId, channelMsgId, CLOSED_THREAD_REACTION);
          await this.tg.sendComment(threadId, "ℹ У этого треда нет активного терминала.");
          return;
        }
        if (!pending) {
          this.stopTyping(threadId);
          if (commentMsgId) await this.tg.react?.(commentMsgId, "🤔");
          await this.tg.sendComment(threadId, "⚠ У этого поста нет активного терминала. Создай новый пост в канале.");
          return;
        }

        if (/^(\/|~\/)/.test(trimmed)) {
          const customPath = trimmed.split(/\s+/)[0];
          const customCwd = path.resolve(resolveHomePath(customPath));
          this.state.deletePending(threadId);
          const parsed = parsePost(pending.text, this.config);
          this.startTyping(threadId);
          try {
            await this.launchThread(
              threadId,
              pending.channel_msg_id,
              path.basename(customCwd) || "custom",
              { cwd: customCwd },
              parsed,
              [...pending.attachments, ...localAttachments],
              pending.prompt_msg_id,
            );
          } catch (err) {
            this.stopTyping(threadId);
            throw err;
          }
          if (commentMsgId) await this.tg.react?.(commentMsgId, "⚡");
          return;
        }

        const matches = this.matchProjectsByQuery(trimmed);
        if (matches.length === 1) {
          const chosen = matches[0];
          this.state.deletePending(threadId);
          const parsed = parsePost(`#${chosen} ${pending.text}`.trim(), this.config);
          this.startTyping(threadId);
          try {
            await this.launchThread(
              threadId,
              pending.channel_msg_id,
              chosen,
              this.config.projects[chosen],
              parsed,
              [...pending.attachments, ...localAttachments],
              pending.prompt_msg_id,
            );
          } catch (err) {
            this.stopTyping(threadId);
            throw err;
          }
          if (commentMsgId) await this.tg.react?.(commentMsgId, "⚡");
          return;
        }

        if (matches.length > 1) {
          this.stopTyping(threadId);
          await this.tg.sendComment(
            threadId,
            `Найдено несколько проектов по «${trimmed}» — выбери нужный:`,
            this.buildProjectButtons(threadId, matches),
          );
          return;
        }

        this.stopTyping(threadId);
        if (commentMsgId) await this.tg.react?.(commentMsgId, "🤔");
        await this.tg.sendComment(
          threadId,
          `Этот пост ещё ждёт выбора проекта («${trimmed || "?"}» не найден в config.yaml). Выбери проект кнопкой ниже или укажи путь (например \`~/src/...\`):`,
          this.buildProjectButtons(threadId, Object.keys(this.config.projects)),
        );
        return;
      }

      if (/^\/stop\b/i.test(trimmed)) {
        this.stopTyping(threadId);
        await this.hc.interrupt(rec.terminal_addr);
        if (commentMsgId) await this.tg.react?.(commentMsgId, "⚡");
        await this.tg.sendComment(threadId, "⏹ Остановлен текущий ход (`interrupt`).");
        return;
      }
      if (isCloseCmd) {
        this.stopTyping(threadId);
        await this.closeTerminal(rec.terminal_addr);
        rec.last_status = "finished";
        if (rec.channel_msg_id === undefined && channelMsgId !== undefined) {
          rec.channel_msg_id = channelMsgId;
        }
        if (rec.status_msg_id) {
          rec.status_updated_ms = Date.now();
          await this.tg.editComment(rec.status_msg_id, `✖ Закрыт \`${rec.terminal_addr}\``).catch(() => {});
        }
        this.state.upsertThread(rec);
        if (commentMsgId) await this.tg.react?.(commentMsgId, "👍");
        await this.reactThread(threadId, rec.channel_msg_id, CLOSED_THREAD_REACTION);
        await this.tg.sendComment(threadId, this.formatClosedMessage(rec));
        return;
      }
      if (/^\/screen\b/i.test(trimmed)) {
        const screen = await this.hc.read(rec.terminal_addr, 40);
        const clipped = screen.trim().slice(-3500) || "(пустой экран)";
        if (commentMsgId) await this.tg.react?.(commentMsgId, "👍");
        await this.tg.sendComment(threadId, `\`\`\`\n${clipped}\n\`\`\``);
        return;
      }
      const cdMatch = trimmed.match(/^\/cd(?:@\S+)?(?:\s+([\s\S]+))?$/i);
      if (cdMatch) {
        const arg = (cdMatch[1] ?? "").trim();
        if (!arg) {
          await this.tg.sendComment(
            threadId,
            "Выбери проект, чтобы перезапустить тред в другой папке:",
            this.buildProjectButtons(threadId, this.existingProjectAliases(), "switch"),
          );
          return;
        }
        if (/^(\/|~\/)/.test(arg)) {
          const customPath = arg.split(/\s+/)[0];
          const customCwd = path.resolve(resolveHomePath(customPath));
          await this.switchThreadToProject(rec, path.basename(customCwd) || "custom", { cwd: customCwd }, commentMsgId);
          return;
        }
        const matches = this.matchProjectsByQuery(arg);
        if (matches.length === 1) {
          const chosen = matches[0];
          await this.switchThreadToProject(rec, chosen, this.config.projects[chosen], commentMsgId);
          return;
        }
        if (matches.length > 1) {
          await this.tg.sendComment(
            threadId,
            `Найдено несколько проектов по «${arg}» — выбери нужный:`,
            this.buildProjectButtons(threadId, matches, "switch"),
          );
          return;
        }
        if (commentMsgId) await this.tg.react?.(commentMsgId, "🤔");
        await this.tg.sendComment(
          threadId,
          `Проект «${arg}» не найден. Выбери кнопкой ниже или укажи путь (например \`~/Projects/...\`):`,
          this.buildProjectButtons(threadId, this.existingProjectAliases(), "switch"),
        );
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
        this.startTyping(threadId);
        try {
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
          rec.last_status = respawned.state === "finished" ? "finished" : (respawned.status?.state ?? "working");
          if (rec.channel_msg_id === undefined && channelMsgId !== undefined) {
            rec.channel_msg_id = channelMsgId;
          }
          if (commentMsgId) rec.last_user_msg_id = commentMsgId;
          this.state.upsertThread(rec);
          if (needsRemotePut) {
            const landed = await this.attachIntoTerminal(respawned.address, rec.machine, localAttachments);
            await this.hc.send(respawned.address, this.formatPromptWithAttachments(trimmed, landed));
          }
          if (commentMsgId) await this.tg.react?.(commentMsgId, "⚡");
          await this.reactThread(threadId, rec.channel_msg_id, "⚡");
          const resumedMsgId = await this.tg.sendComment(threadId, `↻ Возобновлён терминал в Herdr: \`${respawned.address}\``);
          rec.status_msg_id = resumedMsgId;
          rec.status_updated_ms = Date.now();
          this.state.upsertThread(rec);
          if (respawned.state !== "finished" && rec.last_status === "working") {
            this.startTyping(threadId, { forceNow: true });
          } else {
            this.stopTyping(threadId);
          }
        } catch (err) {
          this.stopTyping(threadId);
          throw err;
        }
        return;
      }

      const landed = await this.attachIntoTerminal(rec.terminal_addr, rec.machine, localAttachments);
      const payload = this.formatPromptWithAttachments(trimmed, landed);
      if (payload) {
        this.startTyping(threadId, { forceNow: true });
        try {
          await this.hc.send(rec.terminal_addr, payload);
        } catch (err) {
          this.stopTyping(threadId);
          throw err;
        }
        if (commentMsgId) {
          rec.last_user_msg_id = commentMsgId;
          this.state.upsertThread(rec);
          await this.tg.react?.(commentMsgId, "⚡");
        }
      }
    });
  }

  async handleActionButton(threadId: number, action: "approve" | "approve_session" | "approve_project" | "stop"): Promise<void> {
    return this.withThreadLock(threadId, async () => {
      const rec = this.state.getThread(threadId);
      if (!rec) return;
      if (action === "stop") {
        this.stopTyping(threadId);
        await this.hc.interrupt(rec.terminal_addr);
        await this.tg.sendComment(threadId, "⏹ Отправлен `interrupt`.");
        return;
      }
      const cmds: Record<"approve" | "approve_session" | "approve_project", { cmd: string; label: string }> = {
        approve: { cmd: "/approve", label: "✅ Отправлено `/approve`." },
        approve_session: { cmd: "/approve --session", label: "⚡ Отправлено `/approve --session` (автоаппрув на эту сессию)." },
        approve_project: { cmd: "/approve --project", label: "📌 Отправлено `/approve --project` (автоаппрув всегда в этом проекте)." },
      };
      const chosen = cmds[action];
      await this.hc.send(rec.terminal_addr, chosen.cmd, true);
      await this.tg.sendComment(threadId, chosen.label);
      this.startTyping(threadId, { forceNow: true });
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
      const isWorking = term.state === "live" && statusState === "working";
      if (!isWorking) {
        this.stopTyping(current.thread_id);
      } else {
        this.startTyping(current.thread_id);
      }
      const nowMs = Date.now();

      // 1. Live working status updates (throttled)
      if (isWorking && current.status_msg_id) {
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
            ? [
                [
                  { text: "✅ Approve", data: `act:${current.thread_id}:approve` },
                  { text: "⏹ Stop", data: `act:${current.thread_id}:stop` },
                ],
                [
                  { text: "⚡ Auto (сессия)", data: `act:${current.thread_id}:approve_session` },
                  { text: "📌 Всегда (проект)", data: `act:${current.thread_id}:approve_project` },
                ],
              ]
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
              await this.tg.sendComment(current.thread_id, reply);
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

        if (current.last_status !== "finished") {
          const targetMsgId = current.last_user_msg_id ?? current.thread_id;
          if (targetMsgId === current.thread_id) {
            await this.reactThread(current.thread_id, current.channel_msg_id, "👍");
          } else {
            await this.tg.react?.(targetMsgId, "👍");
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

      if (isWorking && turnIncremented) {
        this.startTyping(current.thread_id, { forceNow: true });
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
