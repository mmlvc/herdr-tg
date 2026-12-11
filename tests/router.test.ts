import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { loadConfig } from "../src/config.ts";
import { buildEngineArgv, makeSlug, parsePost } from "../src/router.ts";
import type { AppConfig } from "../src/types.ts";

const baseConfig: AppConfig = {
  bot_token: "123:abc",
  channel_id: -1001,
  discussion_group_id: -1002,
  allowed_user_id: 42,
  hc_bin: "hc",
  data_dir: "/tmp/herdr-tg-test",
  default_engine: "pi",
  pi_args: [],
  agy_args: ["--dangerously-skip-permissions"],
  claude_args: [],
  codex_args: [],
  projects: {
    "open-jam": {
      cwd: "/home/maksim/Projects/open-jam",
      keywords: ["jam", "canvas", "доска"],
    },
    marketplace: {
      cwd: "/home/maksim/Projects/marketplace-sync",
      keywords: ["ozon", "маркетплейс", "прайс"],
      default_engine: "agy",
    },
  },
};

describe("router: parsePost, makeSlug, buildEngineArgv", () => {
  it("selects project by #tag anywhere in text and strips tag", () => {
    const p = parsePost("/fix У стикеров сломался resize #open-jam", baseConfig);
    assert.equal(p.project, "open-jam");
    assert.equal(p.engine, "pi");
    assert.equal(p.pipeline, "fix");
    assert.match(p.prompt, /team="fix", auto=true/);
    assert.match(p.prompt, /У стикеров сломался resize/);
    assert.ok(!p.prompt.includes("#open-jam"));
  });

  it("auto-matches single project by keyword and falls back to candidates when ambiguous", () => {
    const kwMatch = parsePost("Аня пишет что прайс не сходится", baseConfig);
    assert.equal(kwMatch.project, "marketplace");
    assert.equal(kwMatch.engine, "agy");
    assert.equal(kwMatch.prompt, "Аня пишет что прайс не сходится");

    const unknown = parsePost("Проверь логи за вчера", baseConfig);
    assert.equal(unknown.project, undefined);
    assert.deepEqual(unknown.candidates, ["open-jam", "marketplace"]);

    const withDefault = parsePost("Проверь логи за вчера", { ...baseConfig, default_project: "open-jam" });
    assert.equal(withDefault.project, "open-jam");
  });

  it("parses all prefixes: /investigate, /fix --gate, /build, agy, claude, pi, !cmd", () => {
    const inv = parsePost("#open-jam /investigate Почему не сохраняется зум", baseConfig);
    assert.equal(inv.engine, "pi");
    assert.equal(inv.pipeline, "investigate");
    assert.match(inv.prompt, /team="investigate"/);

    const fixGate = parsePost("/fix --gate Поправь кнопку #open-jam", baseConfig);
    assert.equal(fixGate.pipeline, "fix");
    assert.match(fixGate.prompt, /team="fix", auto=false/);
    assert.ok(!fixGate.prompt.includes("auto=true"));
    assert.match(fixGate.prompt, /Поправь кнопку/);

    const build = parsePost("#open-jam /build Добавить экспорт PNG", baseConfig);
    assert.equal(build.pipeline, "build");
    assert.match(build.prompt, /team="build"/);

    const agy = parsePost("#open-jam agy Сделай ревью UI", baseConfig);
    assert.equal(agy.engine, "agy");
    assert.equal(agy.prompt, "Сделай ревью UI");

    const claude = parsePost("#open-jam claude Refactor parser", baseConfig);
    assert.equal(claude.engine, "claude");
    assert.equal(claude.prompt, "Refactor parser");

    const codex = parsePost("#open-jam codex Inspect auth flow", baseConfig);
    assert.equal(codex.engine, "codex");
    assert.equal(codex.prompt, "Inspect auth flow");

    const codexDefaultCfg: AppConfig = {
      ...baseConfig,
      projects: {
        ...baseConfig.projects,
        codexProj: { cwd: "/tmp/codex-proj", default_engine: "codex" },
      },
    };
    const codexDefault = parsePost("#codexProj Check build", codexDefaultCfg);
    assert.equal(codexDefault.engine, "codex");
    assert.equal(codexDefault.prompt, "Check build");

    const cmd = parsePost("#open-jam !git status -s", baseConfig);
    assert.equal(cmd.engine, "cmd");
    assert.equal(cmd.prompt, "git status -s");
  });

  it("matches short Cyrillic keywords on word boundaries while allowing Russian stem prefixes", () => {
    const cfg: AppConfig = {
      ...baseConfig,
      projects: {
        pricehub: { cwd: "/tmp/pricehub", keywords: ["прайс"] },
        "herdr-tg": { cwd: "/tmp/herdr-tg", keywords: ["тг"] },
      },
    };
    assert.equal(parsePost("Форматирование в тг не работает..", cfg).project, "herdr-tg");
    assert.equal(parsePost("Нужно отгрузить остатки завтра", cfg).project, undefined);
    assert.equal(parsePost("Проверь логи в прайсхабе", cfg).project, "pricehub");
    assert.equal(parsePost("Слово непрайс не должно матчиться", cfg).project, undefined);
  });

  it("builds safe hc names and engine argv for fresh and resumed sessions", () => {
    assert.equal(makeSlug("Fix OAuth 2.0 callback bug!"), "fix-oauth-2-0-ca");
    assert.equal(makeSlug("Проверка кириллицы"), "task");

    const piArgv = buildEngineArgv("pi", "Hello", {
      sessionFile: "/tmp/s.jsonl",
      name: "fix-1",
      project: baseConfig.projects["open-jam"],
      config: baseConfig,
    });
    assert.deepEqual(piArgv, ["pi", "-a", "--session", "/tmp/s.jsonl", "--name", "fix-1", "Hello"]);

    const agyResume = buildEngineArgv("agy", "Next step", {
      name: "agy-1",
      project: baseConfig.projects.marketplace,
      config: baseConfig,
      resume: true,
    });
    assert.deepEqual(agyResume, ["agy", "--dangerously-skip-permissions", "-c", "-i", "Next step"]);

    const codexFresh = buildEngineArgv("codex", "Fix bug", {
      name: "codex-1",
      project: baseConfig.projects["open-jam"],
      config: baseConfig,
    });
    assert.deepEqual(codexFresh, ["codex", "--no-daemon", "Fix bug"]);

    const codexWithArgs = buildEngineArgv("codex", "-flag-like prompt", {
      name: "codex-2",
      project: { ...baseConfig.projects["open-jam"], codex_args: ["--no-daemon", "-s", "workspace-write"] },
      config: baseConfig,
    });
    assert.deepEqual(codexWithArgs, ["codex", "--no-daemon", "-s", "workspace-write", "--", "-flag-like prompt"]);

    const codexRemote = buildEngineArgv("codex", "Hello", {
      name: "codex-3",
      project: { ...baseConfig.projects["open-jam"], codex_args: ["--remote", "ws://127.0.0.1:4500"] },
      config: baseConfig,
    });
    assert.deepEqual(codexRemote, ["codex", "--remote", "ws://127.0.0.1:4500", "Hello"]);

    const codexResume = buildEngineArgv("codex", "Continue", {
      name: "codex-4",
      project: { ...baseConfig.projects["open-jam"], codex_args: ["-a", "never"] },
      config: baseConfig,
      resume: true,
    });
    assert.deepEqual(codexResume, ["codex", "resume", "--no-daemon", "-a", "never", "--last", "Continue"]);
  });

  it("loads default_engine=codex and top-level/project codex_args from config.yaml", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "herdr-tg-cfg-"));
    try {
      const cfgPath = path.join(dir, "config.yaml");
      fs.writeFileSync(
        cfgPath,
        [
          'bot_token: "123:abc"',
          "channel_id: -1001",
          "discussion_group_id: -1002",
          'default_engine: "codex"',
          'codex_args: ["-a", "never"]',
          "projects:",
          "  app:",
          `    cwd: ${JSON.stringify(dir)}`,
          '    codex_args: ["--dangerously-bypass-approvals-and-sandbox"]',
        ].join("\n"),
      );
      const loaded = loadConfig(cfgPath);
      assert.equal(loaded.default_engine, "codex");
      assert.deepEqual(loaded.codex_args, ["-a", "never"]);
      assert.deepEqual(loaded.projects.app.codex_args, ["--dangerously-bypass-approvals-and-sandbox"]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
