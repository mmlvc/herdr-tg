export type EngineKind = "pi" | "agy" | "claude" | "codex" | "cmd";

export interface ProjectConfig {
  cwd: string;
  description?: string;
  machine?: string;
  herdr_space?: string;
  keywords?: string[];
  default_engine?: EngineKind;
  pi_args?: string[];
  agy_args?: string[];
  claude_args?: string[];
  codex_args?: string[];
}

export interface AppConfig {
  bot_token: string;
  channel_id: number;
  discussion_group_id: number;
  hc_bin: string;
  data_dir: string;
  herdr_space?: string;
  default_project?: string;
  default_engine: EngineKind;
  openai_api_key?: string;
  transcription_url?: string;
  transcription_model?: string;
  transcription_cmd?: string;
  pi_args: string[];
  agy_args: string[];
  claude_args: string[];
  codex_args: string[];
  projects: Record<string, ProjectConfig>;
}

export interface HcStatus {
  state: string;
  app?: string;
  kind?: string | null;
  msg?: string;
  progress?: number | null;
  title?: string;
}

export interface HcTerminal {
  address: string;
  state: "live" | "finished" | string;
  cwd: string;
  labels: Record<string, string>;
  name?: string | null;
  status?: HcStatus | null;
  turn?: number;
  exit_code?: number | null;
  reason?: string | null;
}

export interface ThreadRecord {
  thread_id: number;
  channel_msg_id?: number;
  terminal_addr: string;
  terminal_name: string;
  project: string;
  machine?: string;
  cwd: string;
  engine: EngineKind;
  session_file?: string;
  last_turn: number;
  last_status?: string;
  last_jsonl_offset: number;
  last_screen_text?: string;
  last_run_id?: string;
  status_msg_id?: number;
  status_updated_ms?: number;
  last_user_msg_id?: number;
  initial_text?: string;
  initial_attachments?: string[];
  created_at: string;
  updated_at: string;
}

export interface PendingPick {
  thread_id: number;
  channel_msg_id?: number;
  text: string;
  attachments: string[];
  prompt_msg_id?: number;
  created_at: string;
}

export interface StateFile {
  threads: Record<string, ThreadRecord>;
  pending: Record<string, PendingPick>;
}

export interface ParsedPost {
  project?: string;
  candidates: string[];
  engine: EngineKind;
  prompt: string;
  pipeline?: "investigate" | "fix" | "build";
  raw_text: string;
}

export interface HcRunOptions {
  name: string;
  cwd: string;
  machine?: string;
  labels: Record<string, string>;
  argv: string[];
}

export interface HcClient {
  runBg(opts: HcRunOptions): Promise<HcTerminal>;
  get(address: string): Promise<HcTerminal | null>;
  send(address: string, text: string, force?: boolean): Promise<void>;
  interrupt(address: string): Promise<void>;
  kill(address: string): Promise<void>;
  rm(address: string): Promise<void>;
  read(address: string, lines?: number): Promise<string>;
  put(address: string, localPath: string): Promise<string>;
  ensureDir(dirPath: string, machine?: string): Promise<void>;
  readFileText(filePath: string, machine?: string): Promise<string | null>;
  readFileBytes(filePath: string, machine?: string): Promise<Buffer | null>;
  listDirFiles(dirPath: string, machine?: string): Promise<string[]>;
  subscribeEvents(
    label: string,
    onAddressChange: (addr: string, terminal?: HcTerminal) => void,
    signal?: AbortSignal,
  ): void;
}

export interface InlineButton {
  text: string;
  data: string;
}

export interface TelegramClient {
  sendComment(threadId: number, text: string, buttons?: InlineButton[][]): Promise<number>;
  editComment(messageId: number, text: string, buttons?: InlineButton[][]): Promise<void>;
  sendPhotos(threadId: number, photos: Array<{ name: string; data: Buffer }>, caption?: string): Promise<void>;
  sendDocument(threadId: number, doc: { name: string; data: Buffer }, caption?: string): Promise<void>;
  react?(messageId: number, emoji: string): Promise<void>;
  reactChannel?(channelMsgId: number, emoji: string): Promise<void>;
  sendTyping?(threadId: number): Promise<void>;
}
