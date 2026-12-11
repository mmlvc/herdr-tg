import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import type { ProjectConfig } from "./types.ts";

const exec = promisify(execFile);
export type ProjectChoice = { alias: string; project: ProjectConfig };
export type ChooseProject = (text: string, projects: Record<string, ProjectConfig>) => Promise<ProjectChoice | undefined>;
export type CatalogEntry = { alias: string; project: ProjectConfig; summary?: string };

const PROJECT_MARKERS = [".git", "package.json", "pyproject.toml", "go.mod", "Cargo.toml"];
const SCAN_SUBDIRS = ["Projects", "src", "workspace", "work"];
const DEFAULT_HTTP_TIMEOUT_MS = 8000;

const summaryCache = new Map<string, { mtimeMs: number; summary: string }>();
let modelsCache: { path: string; mtimeMs: number; providers: ParsedProvider[] } | undefined;

interface ParsedProvider {
  name: string;
  baseUrl: string;
  api: string;
  apiKeyRef: string;
  modelIds: string[];
}

function cleanSummaryLine(line: string): string {
  return line
    .replace(/^#+\s*/, "")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/[`*_]/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 140);
}

function readCachedSummary(filePath: string, extractor: (raw: string) => string | undefined): string | undefined {
  let stat: fs.Stats;
  try {
    stat = fs.statSync(filePath);
  } catch {
    return undefined;
  }
  const cached = summaryCache.get(filePath);
  if (cached && cached.mtimeMs === stat.mtimeMs) {
    return cached.summary || undefined;
  }
  let summary = "";
  try {
    summary = extractor(fs.readFileSync(filePath, "utf8")) ?? "";
  } catch {
    summary = "";
  }
  summaryCache.set(filePath, { mtimeMs: stat.mtimeMs, summary });
  return summary || undefined;
}

function extractPackageDescription(raw: string): string | undefined {
  try {
    const parsed = JSON.parse(raw) as { description?: unknown };
    if (typeof parsed.description === "string" && parsed.description.trim()) {
      return cleanSummaryLine(parsed.description);
    }
  } catch {}
  return undefined;
}

function extractMarkdownSummary(raw: string): string | undefined {
  let inFence = false;
  for (const rawLine of raw.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line.startsWith("```")) {
      inFence = !inFence;
      continue;
    }
    if (inFence || !line) continue;
    if (/^(<|!\[|\[!\[|---+$|\*\*\*+$|===+$)/.test(line)) continue;
    if (/^#+\s*(readme(\.md)?|agents(\.md)?|project|overview|introduction|table of contents)\s*$/i.test(line)) continue;
    const cleaned = cleanSummaryLine(line);
    if (cleaned.length >= 4) return cleaned;
  }
  return undefined;
}

function resolveProjectSummary(project: ProjectConfig): string | undefined {
  if (project.description?.trim()) return cleanSummaryLine(project.description);
  if (project.machine) return undefined;

  const pkgSummary = readCachedSummary(path.join(project.cwd, "package.json"), extractPackageDescription);
  if (pkgSummary) return pkgSummary;

  for (const doc of ["README.md", "AGENTS.md"]) {
    const docSummary = readCachedSummary(path.join(project.cwd, doc), extractMarkdownSummary);
    if (docSummary) return docSummary;
  }
  return undefined;
}

export function buildProjectCatalog(
  projects: Record<string, ProjectConfig>,
  opts?: { home?: string; scanRoots?: string[] },
): CatalogEntry[] {
  const home = opts?.home ?? os.homedir();
  const entries: CatalogEntry[] = [];
  const known = new Set<string>();

  for (const [alias, project] of Object.entries(projects)) {
    if (!project.machine && !fs.existsSync(project.cwd)) continue;
    if (!project.machine) known.add(project.cwd);
    entries.push({ alias, project, summary: resolveProjectSummary(project) });
  }

  const scanRoots = opts?.scanRoots ?? [home, ...SCAN_SUBDIRS.map((dir) => path.join(home, dir))];
  for (const root of scanRoots) {
    let dirEntries: fs.Dirent[];
    try {
      dirEntries = fs.readdirSync(root, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of dirEntries.sort((a, b) => a.name.localeCompare(b.name))) {
      if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
      const cwd = path.join(root, entry.name);
      if (known.has(cwd) || !PROJECT_MARKERS.some((f) => fs.existsSync(path.join(cwd, f)))) continue;
      known.add(cwd);
      const alias = Object.hasOwn(projects, entry.name) ? cwd : entry.name;
      const project: ProjectConfig = { cwd };
      entries.push({ alias, project, summary: resolveProjectSummary(project) });
    }
  }

  return entries;
}

function loadProviders(modelsPath: string): ParsedProvider[] {
  let stat: fs.Stats;
  try {
    stat = fs.statSync(modelsPath);
  } catch {
    return [];
  }
  if (modelsCache && modelsCache.path === modelsPath && modelsCache.mtimeMs === stat.mtimeMs) {
    return modelsCache.providers;
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(modelsPath, "utf8")) as {
      providers?: Record<string, {
        baseUrl?: unknown;
        api?: unknown;
        apiKey?: unknown;
        models?: Array<{ id?: unknown }>;
      }>;
    };
    const providers: ParsedProvider[] = [];
    for (const [name, p] of Object.entries(parsed.providers ?? {})) {
      if (!p || typeof p !== "object") continue;
      const baseUrl = typeof p.baseUrl === "string" ? p.baseUrl.trim().replace(/\/+$/, "") : "";
      const api = typeof p.api === "string" ? p.api.trim() : "";
      const apiKeyRef = typeof p.apiKey === "string" ? p.apiKey.trim() : "";
      const modelIds = Array.isArray(p.models)
        ? p.models.map((m) => (typeof m?.id === "string" ? m.id.trim() : "")).filter(Boolean)
        : [];
      if (!baseUrl || !api || !apiKeyRef || modelIds.length === 0) continue;
      providers.push({ name, baseUrl, api, apiKeyRef, modelIds });
    }
    modelsCache = { path: modelsPath, mtimeMs: stat.mtimeMs, providers };
    return providers;
  } catch {
    return [];
  }
}

function resolveApiKey(apiKeyRef: string, env: NodeJS.ProcessEnv): string {
  if (apiKeyRef.startsWith("$")) {
    const varName = apiKeyRef.slice(1).trim();
    return varName ? (env[varName]?.trim() ?? "") : "";
  }
  return apiKeyRef;
}

function extractResponsesSseText(sseBody: string): string | undefined {
  let deltaText = "";
  let doneText = "";
  let completedText = "";
  for (const rawLine of sseBody.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line.startsWith("data:")) continue;
    const payload = line.slice(5).trim();
    if (!payload || payload === "[DONE]") continue;
    let evt: Record<string, unknown>;
    try {
      evt = JSON.parse(payload) as Record<string, unknown>;
    } catch {
      continue;
    }
    if (evt.type === "error" || evt.error) return undefined;
    if (evt.type === "response.output_text.delta" && typeof evt.delta === "string") {
      deltaText += evt.delta;
    } else if (evt.type === "response.output_text.done" && typeof evt.text === "string") {
      doneText = evt.text;
    } else if (evt.type === "response.completed") {
      const resp = evt.response as { error?: unknown; output?: Array<{ type?: string; content?: Array<{ text?: string }> }> } | undefined;
      if (resp?.error) return undefined;
      const msg = resp?.output?.find((o) => o.type === "message");
      const text = msg?.content?.map((c) => c.text ?? "").join("") ?? "";
      if (text) completedText = text;
    }
  }
  const out = (doneText || deltaText || completedText).trim();
  return out || undefined;
}

async function classifyWithHttpInternal(
  prompt: string,
  opts?: { modelsPath?: string; env?: NodeJS.ProcessEnv; fetchImpl?: typeof fetch; timeoutMs?: number },
): Promise<{ text: string; provider: string } | undefined> {
  const modelsPath = opts?.modelsPath ?? path.join(os.homedir(), ".pi", "agent", "models.json");
  const env = opts?.env ?? process.env;
  const fetchImpl = opts?.fetchImpl ?? fetch;
  const timeoutMs = opts?.timeoutMs ?? DEFAULT_HTTP_TIMEOUT_MS;

  const candidates = loadProviders(modelsPath)
    .map((p) => ({ ...p, apiKey: resolveApiKey(p.apiKeyRef, env) }))
    .filter((p) => p.apiKey.length > 0 && (p.api === "openai-completions" || p.api === "openai-responses"))
    .sort((a, b) => (a.api === "openai-completions" ? 0 : 1) - (b.api === "openai-completions" ? 0 : 1));

  for (const p of candidates) {
    const model = p.modelIds.includes("gpt-6.2-sol") ? "gpt-6.2-sol" : p.modelIds[0];
    try {
      const signal = AbortSignal.timeout(timeoutMs);
      if (p.api === "openai-completions") {
        const res = await fetchImpl(`${p.baseUrl}/chat/completions`, {
          method: "POST",
          headers: { Authorization: `Bearer ${p.apiKey}`, "Content-Type": "application/json" },
          body: JSON.stringify({
            model,
            messages: [{ role: "user", content: prompt }],
            max_tokens: 16,
            temperature: 0,
          }),
          signal,
        });
        if (!res.ok) continue;
        const data = (await res.json()) as {
          error?: unknown;
          choices?: Array<{ message?: { content?: unknown } }>;
        };
        if (data.error) continue;
        const content = data.choices?.[0]?.message?.content;
        if (typeof content === "string" && content.trim()) {
          return { text: content.trim(), provider: p.name };
        }
      } else if (p.api === "openai-responses") {
        const res = await fetchImpl(`${p.baseUrl}/responses`, {
          method: "POST",
          headers: { Authorization: `Bearer ${p.apiKey}`, "Content-Type": "application/json" },
          body: JSON.stringify({ model, input: prompt, stream: true }),
          signal,
        });
        if (!res.ok) continue;
        const sse = await res.text();
        const text = extractResponsesSseText(sse);
        if (text) return { text, provider: p.name };
      }
    } catch {
      continue;
    }
  }
  return undefined;
}

export async function classifyWithHttp(
  prompt: string,
  opts?: { modelsPath?: string; env?: NodeJS.ProcessEnv; fetchImpl?: typeof fetch; timeoutMs?: number },
): Promise<string | undefined> {
  const result = await classifyWithHttpInternal(prompt, opts);
  return result?.text;
}

export const chooseProjectFromContext: ChooseProject = async (text, projects) => {
  if (!text.trim()) return;
  const home = os.homedir();
  const choices = buildProjectCatalog(projects, { home });
  if (!choices.length) return;

  const catalog = choices.map(({ alias, project, summary }, i) => {
    const shortCwd = project.cwd.startsWith(`${home}/`) ? `~${project.cwd.slice(home.length)}` : project.cwd;
    const descPart = summary ? ` — ${summary}` : "";
    const kwPart = project.keywords?.length ? ` [keywords: ${project.keywords.join(", ")}]` : "";
    return `${i + 1}: ${alias} (${shortCwd})${descPart}${kwPart}`;
  });

  const prompt = [
    "Select the single best project id for the user message, or 0 if it is general / not clearly about any listed project.",
    "Reply with ONLY the numeric id (0..N), nothing else.",
    "",
    "Projects:",
    ...catalog,
    "",
    `Message: ${JSON.stringify(text.slice(0, 5000))}`,
  ].join("\n");

  const t0 = Date.now();
  let answer = "";
  let via = "http";

  const httpResult = await classifyWithHttpInternal(prompt);
  if (httpResult) {
    answer = httpResult.text;
    via = `http:${httpResult.provider}`;
  } else {
    via = "pi-print";
    try {
      const request = exec("pi", [
        "--print", "--no-session", "--no-tools", "--no-extensions", "--no-skills", "--no-context-files",
        "--thinking", "off", prompt,
      ], { cwd: home, timeout: 15000, killSignal: "SIGKILL", maxBuffer: 65536 });
      request.child.stdin?.end();
      const { stdout } = await request;
      answer = stdout.trim();
    } catch {
      answer = "";
    }
  }

  const match = answer.match(/^\s*(\d+)\s*$/);
  const idx = match ? Number(match[1]) : 0;
  const chosen = idx >= 1 && idx <= choices.length ? { alias: choices[idx - 1].alias, project: choices[idx - 1].project } : undefined;
  console.log(`[router] context=${chosen ? chosen.alias : "uncertain"} via=${via} (${Date.now() - t0}ms)`);
  return chosen;
};
