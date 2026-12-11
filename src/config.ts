import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { parse as parseYaml } from "yaml";
import type { AppConfig, EngineKind, ProjectConfig } from "./types.ts";

const VALID_ENGINES = new Set<EngineKind>(["pi", "agy", "claude", "codex", "cmd"]);
export const DEFAULT_HERDR_SPACE = "sp74656c656772616d0000000000000001";

export function normalizeHerdrSpace(raw: unknown): string | undefined {
  if (raw === false) return undefined;
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (!trimmed || /^(off|none)$/i.test(trimmed)) return undefined;
  return trimmed.replace(/^[^/]+\//, "");
}

export function expandEnvVars(raw: string): string {
  return raw.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (_, name: string) => process.env[name] ?? "");
}

export function resolveHomePath(p: string): string {
  if (p === "~") return os.homedir();
  if (p.startsWith("~/")) return path.join(os.homedir(), p.slice(2));
  return p;
}

const strArr = (v: unknown): string[] =>
  Array.isArray(v) ? v.filter((x): x is string => typeof x === "string" && x.trim().length > 0) : [];

const asEngine = (v: unknown, fallback: EngineKind): EngineKind => {
  if (typeof v === "string" && VALID_ENGINES.has(v.trim() as EngineKind)) return v.trim() as EngineKind;
  return fallback;
};

export function resolveConfigPath(explicit?: string): string {
  if (explicit) return path.resolve(resolveHomePath(explicit));
  if (process.env.HERDR_TG_CONFIG) return path.resolve(resolveHomePath(process.env.HERDR_TG_CONFIG));
  const local = path.resolve(process.cwd(), "config.yaml");
  if (fs.existsSync(local)) return local;
  return path.join(os.homedir(), ".herdr-tg", "config.yaml");
}

export function loadConfig(filePath?: string): AppConfig {
  const resolved = resolveConfigPath(filePath);
  if (!fs.existsSync(resolved)) {
    throw new Error(`Missing config file: ${resolved}`);
  }
  const expanded = expandEnvVars(fs.readFileSync(resolved, "utf8"));
  const raw = (parseYaml(expanded) as Record<string, unknown>) ?? {};

  const botToken = typeof raw.bot_token === "string" ? raw.bot_token.trim() : "";
  if (!botToken) throw new Error("config.yaml: bot_token is required");

  const channelId = Number(raw.channel_id);
  if (!Number.isInteger(channelId) || channelId === 0) {
    throw new Error("config.yaml: channel_id must be a non-zero integer");
  }
  const discussionGroupId = Number(raw.discussion_group_id);
  if (!Number.isInteger(discussionGroupId) || discussionGroupId === 0) {
    throw new Error("config.yaml: discussion_group_id must be a non-zero integer");
  }

  const rawProjects = raw.projects;
  if (!rawProjects || typeof rawProjects !== "object" || Array.isArray(rawProjects)) {
    throw new Error("config.yaml: projects map is required");
  }

  const defaultEngine = asEngine(raw.default_engine, "pi");
  const projects: Record<string, ProjectConfig> = {};
  for (const [alias, val] of Object.entries(rawProjects as Record<string, unknown>)) {
    if (!val || typeof val !== "object" || Array.isArray(val)) continue;
    const p = val as Record<string, unknown>;
    const rawCwd = typeof p.cwd === "string" ? p.cwd.trim() : "";
    if (!rawCwd) throw new Error(`config.yaml: projects.${alias}.cwd is required`);
    const machine = typeof p.machine === "string" && p.machine.trim() ? p.machine.trim() : undefined;
    projects[alias] = {
      cwd: machine ? rawCwd : path.resolve(resolveHomePath(rawCwd)),
      ...(typeof p.description === "string" && p.description.trim() ? { description: p.description.trim() } : {}),
      ...(machine ? { machine } : {}),
      ...(p.herdr_space !== undefined ? { herdr_space: normalizeHerdrSpace(p.herdr_space) ?? "" } : {}),
      ...(Array.isArray(p.keywords) ? { keywords: strArr(p.keywords) } : {}),
      ...(typeof p.default_engine === "string" ? { default_engine: asEngine(p.default_engine, defaultEngine) } : {}),
      ...(Array.isArray(p.pi_args) ? { pi_args: strArr(p.pi_args) } : {}),
      ...(Array.isArray(p.agy_args) ? { agy_args: strArr(p.agy_args) } : {}),
      ...(Array.isArray(p.claude_args) ? { claude_args: strArr(p.claude_args) } : {}),
      ...(Array.isArray(p.codex_args) ? { codex_args: strArr(p.codex_args) } : {}),
    };
  }

  if (Object.keys(projects).length === 0) {
    throw new Error("config.yaml: at least one project must be configured");
  }

  const defaultProject = typeof raw.default_project === "string" && raw.default_project.trim()
    ? raw.default_project.trim()
    : undefined;
  if (defaultProject && !projects[defaultProject]) {
    throw new Error(`config.yaml: default_project "${defaultProject}" not found in projects`);
  }

  const rawDataDir = typeof raw.data_dir === "string" && raw.data_dir.trim() ? raw.data_dir.trim() : "~/.herdr-tg";
  const herdrSpace = raw.herdr_space === undefined ? DEFAULT_HERDR_SPACE : normalizeHerdrSpace(raw.herdr_space);
  const optStr = (v: unknown): string | undefined => (typeof v === "string" && v.trim() ? v.trim() : undefined);
  return {
    bot_token: botToken,
    channel_id: channelId,
    discussion_group_id: discussionGroupId,
    hc_bin: typeof raw.hc_bin === "string" && raw.hc_bin.trim() ? raw.hc_bin.trim() : "hc",
    data_dir: path.resolve(resolveHomePath(rawDataDir)),
    ...(herdrSpace ? { herdr_space: herdrSpace } : {}),
    default_project: defaultProject,
    default_engine: defaultEngine,
    openai_api_key: optStr(raw.openai_api_key) ?? optStr(process.env.OPENAI_API_KEY),
    transcription_url: optStr(raw.transcription_url),
    transcription_model: optStr(raw.transcription_model),
    transcription_cmd: optStr(raw.transcription_cmd),
    pi_args: strArr(raw.pi_args),
    agy_args: strArr(raw.agy_args),
    claude_args: strArr(raw.claude_args),
    codex_args: strArr(raw.codex_args),
    projects,
  };
}
