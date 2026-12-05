import path from "node:path";
import type { HcClient } from "./types.ts";

export interface PiDeltaResult {
  replies: string[];
  nextOffset: number;
}

export function extractPiAssistantDelta(jsonlContent: string, prevLineOffset: number): PiDeltaResult {
  const lines = jsonlContent.split(/\r?\n/);
  // Trim trailing empty line caused by final newline
  if (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();

  const replies: string[] = [];
  let cursor = Math.max(0, prevLineOffset);

  for (let i = cursor; i < lines.length; i++) {
    const raw = lines[i].trim();
    if (!raw) {
      cursor = i + 1;
      continue;
    }
    let entry: Record<string, any>;
    try {
      entry = JSON.parse(raw) as Record<string, any>;
    } catch {
      // Stop before a partially flushed trailing line so next poll retries it
      if (i === lines.length - 1) break;
      cursor = i + 1;
      continue;
    }
    cursor = i + 1;

    const msg = entry.type === "message" && entry.message ? entry.message : entry;
    if (msg?.role !== "assistant") continue;

    let text = "";
    if (typeof msg.content === "string") {
      text = msg.content.trim();
    } else if (Array.isArray(msg.content)) {
      text = msg.content
        .filter((b: any) => b?.type === "text" && typeof b.text === "string" && b.text.trim())
        .map((b: any) => b.text.trim())
        .join("\n\n")
        .trim();
    }
    if (text) replies.push(text);
  }

  return { replies, nextOffset: cursor };
}

export function computeScreenDelta(prevText: string | undefined, nextText: string, maxChars = 3500): string {
  const nextLines = nextText.replace(/\r\n/g, "\n").split("\n").map((l) => l.trimEnd());
  while (nextLines.length > 0 && !nextLines[nextLines.length - 1]) nextLines.pop();
  if (nextLines.length === 0) return "";

  if (!prevText) {
    const joined = nextLines.slice(-60).join("\n").trim();
    return joined.length > maxChars ? joined.slice(-maxChars) : joined;
  }

  const prevLines = prevText.replace(/\r\n/g, "\n").split("\n").map((l) => l.trimEnd());
  while (prevLines.length > 0 && !prevLines[prevLines.length - 1]) prevLines.pop();

  // Find longest suffix of prevLines matching a slice in nextLines
  let startIdx = 0;
  const tail = prevLines.slice(-15);
  if (tail.length > 0) {
    const anchor = tail[tail.length - 1];
    for (let i = nextLines.length - 1; i >= 0; i--) {
      if (nextLines[i] === anchor) {
        startIdx = i + 1;
        break;
      }
    }
  }
  const delta = nextLines.slice(startIdx).join("\n").trim();
  if (!delta) return "";
  return delta.length > maxChars ? delta.slice(-maxChars) : delta;
}

export function splitTelegramText(text: string, maxLen = 3900): string[] {
  const trimmed = text.trim();
  if (!trimmed) return [];
  if (trimmed.length <= maxLen) return [trimmed];

  const chunks: string[] = [];
  let rest = trimmed;
  while (rest.length > maxLen) {
    let splitAt = rest.lastIndexOf("\n\n", maxLen);
    if (splitAt < maxLen * 0.4) splitAt = rest.lastIndexOf("\n", maxLen);
    if (splitAt < maxLen * 0.4) splitAt = rest.lastIndexOf(" ", maxLen);
    if (splitAt <= 0) splitAt = maxLen;
    chunks.push(rest.slice(0, splitAt).trim());
    rest = rest.slice(splitAt).trim();
  }
  if (rest) chunks.push(rest);
  return chunks;
}

export interface AgentOsArtifacts {
  runId?: string;
  prUrl?: string;
  screenshots: Array<{ name: string; data: Buffer }>;
}

export async function collectNewAgentOsArtifacts(
  hc: HcClient,
  cwd: string,
  machine: string | undefined,
  lastRunId: string | undefined,
): Promise<AgentOsArtifacts> {
  const joinPath = machine ? path.posix.join : path.join;
  const latestPath = joinPath(cwd, ".agent", "runs", "latest.json");
  const raw = await hc.readFileText(latestPath, machine);
  if (!raw) return { screenshots: [] };

  let run: { id?: string; status?: string; artifacts_dir?: string; pr_url?: string };
  try {
    run = JSON.parse(raw) as typeof run;
  } catch {
    return { screenshots: [] };
  }
  if (!run.id || run.status !== "done" || run.id === lastRunId) {
    return { screenshots: [] };
  }

  const artDir = run.artifacts_dir || joinPath(cwd, ".agent", "runs", run.id, "artifacts");
  const shotsDir = joinPath(artDir, "screenshots");
  const files = (await hc.listDirFiles(shotsDir, machine))
    .filter((f) => /\.(png|jpe?g)$/i.test(f))
    .slice(0, 10);

  const screenshots: Array<{ name: string; data: Buffer }> = [];
  for (const name of files) {
    const bytes = await hc.readFileBytes(joinPath(shotsDir, name), machine);
    if (bytes && bytes.length > 0 && bytes.length <= 10 * 1024 * 1024) {
      screenshots.push({ name, data: bytes });
    }
  }

  return { runId: run.id, prUrl: run.pr_url, screenshots };
}
