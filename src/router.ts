import type { AppConfig, EngineKind, ParsedPost, ProjectConfig } from "./types.ts";

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function wrapPipelinePrompt(pipeline: "investigate" | "fix" | "build", auto: boolean, task: string): string {
  const body = task.trim() || "(see attached files)";
  if (pipeline === "investigate") {
    return `Immediately call tool \`team_run\` with action="start", team="investigate", and a complete self-contained \`task\` compiled from this request. Do NOT ask clarifying questions.\n\nRequest:\n${body}`;
  }
  if (pipeline === "fix") {
    return `Immediately call tool \`team_run\` with action="start", team="fix"${auto ? ", auto=true" : ", auto=false"}, and a complete self-contained \`task\` compiled from this request. Do NOT ask clarifying questions.\n\nRequest:\n${body}`;
  }
  return `Immediately call tool \`team_run\` with action="start", team="build", and a complete self-contained \`task\` compiled from this request so the plan is prepared for review.\n\nRequest:\n${body}`;
}

export function parsePost(rawText: string, config: AppConfig): ParsedPost {
  const aliases = Object.keys(config.projects);
  const aliasByLower = new Map(aliases.map((a) => [a.toLowerCase(), a]));

  let working = rawText.trim();
  let explicitProject: string | undefined;

  // Match #<alias> token anywhere in text (case-insensitive)
  working = working.replace(/(^|\s)#([A-Za-z0-9_-]+)(?=\s|$|[,.:;!?])/g, (full, lead: string, tag: string) => {
    const matched = aliasByLower.get(tag.toLowerCase());
    if (matched && !explicitProject) {
      explicitProject = matched;
      return lead ? " " : "";
    }
    return full;
  }).trim();

  // Match keywords if no explicit #tag
  let project = explicitProject;
  let candidates: string[] = [];
  if (!project) {
    const lowerText = working.toLowerCase();
    const matchedByKw: string[] = [];
    for (const [alias, proj] of Object.entries(config.projects)) {
      const kws = proj.keywords ?? [];
      if (kws.some((kw) => {
        const k = kw.trim().toLowerCase();
        if (!k) return false;
        if (/\s/.test(k)) {
          return lowerText.includes(k);
        }
        if (/^[a-z0-9_-]+$/i.test(k) || k.length <= 3) {
          return new RegExp(`(^|[^\\p{L}\\p{N}_-])${escapeRegExp(k)}(?=$|[^\\p{L}\\p{N}_-])`, "iu").test(lowerText);
        }
        return new RegExp(`(^|[^\\p{L}\\p{N}_-])${escapeRegExp(k)}`, "iu").test(lowerText);
      })) {
        matchedByKw.push(alias);
      }
    }

    if (matchedByKw.length === 1) {
      project = matchedByKw[0];
    } else if (config.default_project && config.projects[config.default_project]) {
      project = config.default_project;
    } else {
      candidates = matchedByKw.length > 0 ? matchedByKw : aliases;
    }
  }

  const projCfg = project ? config.projects[project] : undefined;
  let engine: EngineKind = projCfg?.default_engine ?? config.default_engine;
  let pipeline: ParsedPost["pipeline"];
  let prompt = working;

  const invMatch = working.match(/^\/investigate(?:\s+([\s\S]*))?$/i);
  const fixMatch = working.match(/^\/fix(?:\s+([\s\S]*))?$/i);
  const buildMatch = working.match(/^\/build(?:\s+([\s\S]*))?$/i);
  const agyMatch = working.match(/^agy(?:\s+([\s\S]*))?$/i);
  const claudeMatch = working.match(/^claude(?:\s+([\s\S]*))?$/i);
  const codexMatch = working.match(/^codex(?:\s+([\s\S]*))?$/i);
  const piMatch = working.match(/^pi(?:\s+([\s\S]*))?$/i);
  const cmdMatch = working.match(/^!\s*([\s\S]+)$/);

  if (invMatch) {
    engine = "pi";
    pipeline = "investigate";
    prompt = wrapPipelinePrompt("investigate", true, invMatch[1] ?? "");
  } else if (fixMatch) {
    engine = "pi";
    pipeline = "fix";
    const rest = (fixMatch[1] ?? "").trim();
    const hasGate = /(?:^|\s)--gate(?=\s|$)/i.test(rest);
    const cleaned = rest.replace(/(?:^|\s)--gate(?=\s|$)/gi, " ").trim();
    prompt = wrapPipelinePrompt("fix", !hasGate, cleaned);
  } else if (buildMatch) {
    engine = "pi";
    pipeline = "build";
    prompt = wrapPipelinePrompt("build", false, buildMatch[1] ?? "");
  } else if (cmdMatch) {
    engine = "cmd";
    prompt = cmdMatch[1].trim();
  } else if (agyMatch) {
    engine = "agy";
    prompt = (agyMatch[1] ?? "").trim();
  } else if (claudeMatch) {
    engine = "claude";
    prompt = (claudeMatch[1] ?? "").trim();
  } else if (codexMatch) {
    engine = "codex";
    prompt = (codexMatch[1] ?? "").trim();
  } else if (piMatch) {
    engine = "pi";
    prompt = (piMatch[1] ?? "").trim();
  }

  return { project, candidates, engine, prompt, pipeline, raw_text: rawText };
}

export function makeSlug(text: string): string {
  const clean = text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 16)
    .replace(/-+$/g, "");
  return clean || "task";
}

export function buildEngineArgv(
  engine: EngineKind,
  prompt: string,
  opts: { sessionFile?: string; name: string; project: ProjectConfig; config: AppConfig; resume?: boolean },
): string[] {
  if (engine === "pi") {
    const extra = opts.project.pi_args ?? opts.config.pi_args;
    return [
      "pi",
      "-a",
      ...(opts.sessionFile ? ["--session", opts.sessionFile] : []),
      "--name",
      opts.name,
      ...extra,
      ...(prompt ? [prompt] : []),
    ];
  }
  if (engine === "agy") {
    const extra = opts.project.agy_args ?? opts.config.agy_args;
    if (opts.resume) {
      return ["agy", ...extra, "-c", ...(prompt ? ["-i", prompt] : [])];
    }
    return ["agy", ...extra, ...(prompt ? ["-i", prompt] : [])];
  }
  if (engine === "claude") {
    const extra = opts.project.claude_args ?? opts.config.claude_args;
    return ["claude", ...extra, ...(opts.resume ? ["-c"] : []), ...(prompt ? [prompt] : [])];
  }
  if (engine === "codex") {
    const extra = opts.project.codex_args ?? opts.config.codex_args;
    const needsNoDaemon = !extra.includes("--no-daemon") && !extra.includes("--remote");
    const flags = needsNoDaemon ? ["--no-daemon", ...extra] : [...extra];
    const promptArgs = prompt ? (prompt.startsWith("-") ? ["--", prompt] : [prompt]) : [];
    if (opts.resume) {
      return ["codex", "resume", ...flags, "--last", ...promptArgs];
    }
    return ["codex", ...flags, ...promptArgs];
  }
  return ["bash", "-lc", prompt || "zsh"];
}
