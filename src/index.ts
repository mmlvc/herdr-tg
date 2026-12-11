import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Bot, GrammyError, InputFile, type Context } from "grammy";
import { parse as parseYaml } from "yaml";
import { HerdrTgBridge } from "./bridge.ts";
import { expandEnvVars, loadConfig, resolveConfigPath } from "./config.ts";
import { RealHcClient } from "./hc.ts";
import { StateStore } from "./state.ts";
import type { InlineButton, TelegramClient } from "./types.ts";
import { formatTelegram, splitFormattedTelegram } from "./telegram-format.ts";
import { transcribeAudioFile } from "./voice.ts";

function buildReplyMarkup(buttons?: InlineButton[][]) {
  if (!buttons || buttons.length === 0) return undefined;
  return {
    inline_keyboard: buttons.map((row) =>
      row.map((b) => ({ text: b.text, callback_data: b.data })),
    ),
  };
}

export function createGrammyClient(bot: Bot, groupId: number, channelId: number): TelegramClient {
  const replyParams = (threadId: number) => ({ message_id: threadId, allow_sending_without_reply: true });
  return {
    async sendComment(threadId: number, text: string, buttons?: InlineButton[][]): Promise<number> {
      let firstId: number | undefined;
      for (const chunk of splitFormattedTelegram(text)) {
        const options = {
          reply_parameters: replyParams(threadId),
          reply_markup: firstId === undefined ? buildReplyMarkup(buttons) : undefined,
        };
        const msg = await bot.api.sendMessage(groupId, chunk.text, { ...options, entities: chunk.entities })
          .catch((err: unknown) => {
            if (!(err instanceof GrammyError) || err.error_code !== 400 || !/entit/i.test(err.description)) throw err;
            return bot.api.sendMessage(groupId, chunk.text, options);
          });
        firstId ??= msg.message_id;
      }
      if (firstId === undefined) throw new Error("Cannot send an empty Telegram comment");
      return firstId;
    },
    async editComment(messageId: number, text: string, buttons?: InlineButton[][]): Promise<void> {
      const formatted = formatTelegram(text);
      await bot.api.editMessageText(groupId, messageId, formatted.text, {
        entities: formatted.entities,
        reply_markup: buildReplyMarkup(buttons) ?? { inline_keyboard: [] },
      });
    },
    async sendPhotos(threadId: number, photos: Array<{ name: string; data: Buffer }>, caption?: string): Promise<void> {
      if (photos.length === 0) return;
      if (photos.length === 1) {
        await bot.api.sendPhoto(groupId, new InputFile(photos[0].data, photos[0].name), {
          reply_parameters: replyParams(threadId),
          ...(caption ? { caption } : {}),
        });
        return;
      }
      await bot.api.sendMediaGroup(
        groupId,
        photos.slice(0, 10).map((p, idx) => ({
          type: "photo" as const,
          media: new InputFile(p.data, p.name),
          ...(idx === 0 && caption ? { caption } : {}),
        })),
        { reply_parameters: replyParams(threadId) },
      );
    },
    async sendDocument(threadId: number, doc: { name: string; data: Buffer }, caption?: string): Promise<void> {
      await bot.api.sendDocument(groupId, new InputFile(doc.data, doc.name), {
        reply_parameters: replyParams(threadId),
        ...(caption ? { caption } : {}),
      });
    },
    async react(messageId: number, emoji: string): Promise<void> {
      await bot.api.setMessageReaction(groupId, messageId, [{ type: "emoji", emoji: emoji as any }]).catch(() => {});
    },
    async reactChannel(channelMsgId: number, emoji: string): Promise<void> {
      await bot.api.setMessageReaction(channelId, channelMsgId, [{ type: "emoji", emoji: emoji as any }]).catch(() => {});
    },
    async sendTyping(threadId: number): Promise<void> {
      await bot.api.sendChatAction(groupId, "typing", { message_thread_id: threadId }).catch((err: unknown) => {
        if (err instanceof GrammyError && err.error_code === 400 && /thread|topic|forum/i.test(err.description)) {
          return bot.api.sendChatAction(groupId, "typing").catch(() => {});
        }
      });
    },
  };
}

interface DownloadedMedia {
  attachments: string[];
  transcripts: string[];
}

async function downloadInboundMedia(
  bot: Bot,
  token: string,
  downloadsDir: string,
  ctx: Context,
  transcribeOpts: { cmd?: string; apiKey?: string; apiUrl?: string; model?: string },
): Promise<DownloadedMedia> {
  const msg = ctx.message;
  if (!msg) return { attachments: [], transcripts: [] };
  fs.mkdirSync(downloadsDir, { recursive: true });

  const items: Array<{ fileId: string; fileName: string; isAudio: boolean }> = [];
  if (msg.photo && msg.photo.length > 0) {
    const largest = msg.photo[msg.photo.length - 1];
    items.push({ fileId: largest.file_id, fileName: `photo-${msg.message_id}.jpg`, isAudio: false });
  }
  if (msg.document) {
    const safeName = (msg.document.file_name || `file-${msg.message_id}`).replace(/[^A-Za-z0-9._-]/g, "_");
    items.push({ fileId: msg.document.file_id, fileName: `${msg.message_id}-${safeName}`, isAudio: false });
  }
  if (msg.voice) {
    items.push({ fileId: msg.voice.file_id, fileName: `voice-${msg.message_id}.ogg`, isAudio: true });
  }
  if (msg.audio) {
    const safeName = (msg.audio.file_name || `audio-${msg.message_id}.mp3`).replace(/[^A-Za-z0-9._-]/g, "_");
    items.push({ fileId: msg.audio.file_id, fileName: `${msg.message_id}-${safeName}`, isAudio: true });
  }

  const attachments: string[] = [];
  const transcripts: string[] = [];
  for (const item of items) {
    const info = await bot.api.getFile(item.fileId);
    if (!info.file_path) continue;
    const url = `https://api.telegram.org/file/bot${token}/${info.file_path}`;
    const res = await fetch(url);
    if (!res.ok) continue;
    const buf = Buffer.from(await res.arrayBuffer());
    const dest = path.join(downloadsDir, item.fileName);
    fs.writeFileSync(dest, buf);

    if (item.isAudio) {
      const transcript = await transcribeAudioFile(dest, transcribeOpts);
      if (transcript) {
        transcripts.push(transcript);
        continue;
      }
    }
    attachments.push(dest);
  }
  return { attachments, transcripts };
}

function combineTextAndTranscripts(baseText: string, transcripts: string[]): string {
  const voiceBlock = transcripts.map((t) => `🎙 [Голосовое]: ${t}`).join("\n");
  return [voiceBlock, baseText.trim()].filter(Boolean).join("\n\n");
}

function resolveSetupToken(configPath?: string): string {
  const fromEnv = (process.env.HERDR_TG_BOT_TOKEN || "").trim();
  if (fromEnv) return fromEnv;
  const resolved = resolveConfigPath(configPath);
  if (fs.existsSync(resolved)) {
    try {
      const raw = parseYaml(expandEnvVars(fs.readFileSync(resolved, "utf8"))) as Record<string, unknown>;
      if (typeof raw?.bot_token === "string" && raw.bot_token.trim()) return raw.bot_token.trim();
    } catch {}
  }
  throw new Error("HERDR_TG_BOT_TOKEN env var or bot_token in config.yaml is required for --setup");
}

async function runSetupMode(configPath?: string): Promise<void> {
  const token = resolveSetupToken(configPath);
  const bot = new Bot(token);
  let detectedChannelId: number | undefined;
  let detectedGroupId: number | undefined;

  console.log("herdr-tg --setup mode active.");
  console.log("1. Send a test post into your private Telegram Channel (with Comments enabled).");
  console.log("2. Reply to that post in the Discussion Group comments.");
  console.log("3. Copy the printed IDs into config.yaml, then press Ctrl+C.\n");

  const handler = async (ctx: Context) => {
    const msg = ctx.message ?? ctx.channelPost;
    if (!msg) return;
    if (msg.chat.type === "channel") detectedChannelId = msg.chat.id;
    if (msg.is_automatic_forward && msg.sender_chat?.type === "channel") {
      detectedChannelId = msg.sender_chat.id;
      detectedGroupId = msg.chat.id;
    } else if (msg.chat.type === "supergroup" || msg.chat.type === "group") {
      detectedGroupId = msg.chat.id;
    }

    const info = {
      chat_id: msg.chat.id,
      chat_type: msg.chat.type,
      is_automatic_forward: Boolean(msg.is_automatic_forward),
      sender_chat_id: msg.sender_chat?.id ?? null,
      from_id: msg.from?.id ?? null,
      message_id: msg.message_id,
      message_thread_id: msg.message_thread_id ?? null,
    };
    console.log("DETECTED:", JSON.stringify(info));

    const snippet = [
      "Detected IDs for config.yaml:",
      `channel_id: ${detectedChannelId ?? -1000000000000}`,
      `discussion_group_id: ${detectedGroupId ?? -1000000000000}`,
    ].join("\n");

    if (msg.chat.type !== "channel") {
      await ctx.reply(`\`\`\`yaml\n${snippet}\n\`\`\``, {
        parse_mode: "Markdown",
        ...(msg.message_thread_id
          ? { reply_parameters: { message_id: msg.message_thread_id, allow_sending_without_reply: true } }
          : {}),
      }).catch(() => {});
    }
  };

  bot.on("message", handler);
  bot.on("channel_post", handler);
  process.once("SIGINT", () => void bot.stop());
  process.once("SIGTERM", () => void bot.stop());
  await bot.start();
}

interface MediaGroupBuffer {
  threadId: number;
  channelMsgId?: number;
  texts: string[];
  attachments: string[];
  timer: NodeJS.Timeout;
}

export async function main(argv = process.argv.slice(2)): Promise<void> {
  if (argv.includes("--help") || argv.includes("-h")) {
    console.log("Usage: herdr-tg [--setup] [--config <path>] [--help]");
    return;
  }

  const cfgIdx = argv.indexOf("--config");
  const configPath = cfgIdx >= 0 ? argv[cfgIdx + 1] : undefined;

  if (argv.includes("--setup")) {
    await runSetupMode(configPath);
    return;
  }

  const config = loadConfig(configPath);
  fs.mkdirSync(config.data_dir, { recursive: true });
  const downloadsDir = path.join(config.data_dir, "downloads");
  const transcribeOpts = {
    cmd: config.transcription_cmd,
    apiKey: config.openai_api_key,
    apiUrl: config.transcription_url,
    model: config.transcription_model,
  };

  const bot = new Bot(config.bot_token);
  const state = new StateStore(config.data_dir);
  const hc = new RealHcClient(config.hc_bin);
  const tg = createGrammyClient(bot, config.discussion_group_id, config.channel_id);
  const bridge = new HerdrTgBridge(config, state, hc, tg);

  const albumBuffers = new Map<string, MediaGroupBuffer>();

  bot.on("message", async (ctx) => {
    const msg = ctx.message;
    if (!msg || msg.chat.id !== config.discussion_group_id) return;

    // 1. Automatic forward from the linked channel = new channel post -> new Herdr terminal
    if (msg.is_automatic_forward && msg.sender_chat?.id === config.channel_id) {
      const channelMsgId = msg.forward_origin?.type === "channel" ? msg.forward_origin.message_id : undefined;
      const media = await downloadInboundMedia(bot, config.bot_token, downloadsDir, ctx, transcribeOpts)
        .catch(() => ({ attachments: [], transcripts: [] }));
      const text = combineTextAndTranscripts(msg.text || msg.caption || "", media.transcripts);

      if (msg.media_group_id) {
        const key = msg.media_group_id;
        const existing = albumBuffers.get(key);
        if (existing) {
          clearTimeout(existing.timer);
          if (text) existing.texts.push(text);
          existing.attachments.push(...media.attachments);
          existing.timer = setTimeout(() => {
            albumBuffers.delete(key);
            void bridge.handleChannelPost(existing.threadId, existing.channelMsgId, existing.texts.join("\n"), existing.attachments);
          }, 600);
          return;
        }
        const entry: MediaGroupBuffer = {
          threadId: msg.message_id,
          channelMsgId,
          texts: text ? [text] : [],
          attachments: media.attachments,
          timer: setTimeout(() => {
            albumBuffers.delete(key);
            void bridge.handleChannelPost(entry.threadId, entry.channelMsgId, entry.texts.join("\n"), entry.attachments);
          }, 600),
        };
        albumBuffers.set(key, entry);
        return;
      }

      await bridge.handleChannelPost(msg.message_id, channelMsgId, text, media.attachments);
      return;
    }

    // 2. Comment inside a channel post's thread (all group members + anonymous admins; ignore third-party bots)
    const isAnonymousChatSender =
      msg.sender_chat?.id === config.channel_id ||
      msg.sender_chat?.id === config.discussion_group_id;
    if (msg.from?.is_bot && !isAnonymousChatSender) return;

    const threadId = msg.message_thread_id ?? msg.reply_to_message?.message_id;
    if (!threadId) return;

    const rawText = (msg.text || msg.caption || "").trim();
    if (/^\/id\b/i.test(rawText)) {
      await tg.sendComment(
        threadId,
        `channel_id: \`${config.channel_id}\`\ndiscussion_group_id: \`${config.discussion_group_id}\`\nthread_id: \`${threadId}\`\nuser_id: \`${msg.from?.id ?? msg.sender_chat?.id ?? "unknown"}\``,
      );
      return;
    }

    const media = await downloadInboundMedia(bot, config.bot_token, downloadsDir, ctx, transcribeOpts)
      .catch(() => ({ attachments: [], transcripts: [] }));
    const text = combineTextAndTranscripts(rawText, media.transcripts);
    if (!text && media.attachments.length === 0) return;

    const replyChannelMsgId =
      msg.reply_to_message?.is_automatic_forward && msg.reply_to_message.forward_origin?.type === "channel"
        ? msg.reply_to_message.forward_origin.message_id
        : undefined;

    await bridge.handleComment(threadId, text, media.attachments, msg.message_id, replyChannelMsgId);
  });

  bot.on("callback_query:data", async (ctx) => {
    if (ctx.callbackQuery.message?.chat.id !== config.discussion_group_id) {
      await ctx.answerCallbackQuery();
      return;
    }
    const data = ctx.callbackQuery.data;
    const pickMatch = data.match(/^pick:(\d+):(.+)$/);
    if (pickMatch) {
      await ctx.answerCallbackQuery({ text: `Запускаю #${pickMatch[2]}` });
      await bridge.handleProjectPick(Number(pickMatch[1]), pickMatch[2]);
      return;
    }
    const switchMatch = data.match(/^switch:(\d+):(.+)$/);
    if (switchMatch) {
      await ctx.answerCallbackQuery({ text: `Переключаю на #${switchMatch[2]}` });
      await bridge.handleProjectSwitch(Number(switchMatch[1]), switchMatch[2]);
      return;
    }
    const actMatch = data.match(/^act:(\d+):(approve(?:_session|_project)?|stop)$/);
    if (actMatch) {
      await ctx.answerCallbackQuery({ text: actMatch[2] });
      await bridge.handleActionButton(Number(actMatch[1]), actMatch[2] as "approve" | "approve_session" | "approve_project" | "stop");
      return;
    }
    await ctx.answerCallbackQuery();
  });

  bot.catch((err) => {
    console.error("herdr-tg bot error:", err.error);
  });

  const abort = new AbortController();
  const shutdown = () => {
    bridge.stopAllTyping();
    abort.abort();
    void bot.stop();
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);

  await bridge.reconcileStartup();
  hc.subscribeEvents("herdr_tg=1", (addr, term) => {
    void bridge.handleTerminalUpdate(addr, term).catch((err) => {
      console.error(`terminal update error (${addr}):`, err);
    });
  }, abort.signal);

  await bot.api.setMyCommands([
    { command: "cd", description: "Перезапустить тред в другом проекте" },
    { command: "close", description: "Закрыть тред и терминал в Herdr" },
    { command: "stop", description: "Остановить текущий ход (interrupt)" },
    { command: "screen", description: "Показать экран терминала" },
    { command: "id", description: "Показать ID канала, группы и треда" },
  ]).catch((err) => {
    console.error("setMyCommands failed:", err);
  });

  console.log(`herdr-tg listening (channel=${config.channel_id}, group=${config.discussion_group_id})`);
  await bot.start({ drop_pending_updates: false });
}

const isEntry = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isEntry) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
