import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pruneAllowlist, researchSpawnPlan, researchSurface, wantsResearch } from "../modules/research-surface.ts";
import { FULL_TOOLS, MCP_CATALOG_NAME, LOCAL_READONLY_TOOLS, READONLY_TOOLS, RESEARCH_MCP_SERVERS, VALIDATOR_TOOLS } from "../modules/runtime.ts";

const dirs: string[] = [];
afterEach(() => { while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true }); });

function fixture(opts: { webSearch?: boolean; readUrl?: boolean; adapter?: boolean; mcp?: Record<string, unknown> | "invalid" }): string {
  const dir = mkdtempSync(join(tmpdir(), "fh-research-")); dirs.push(dir);
  const touch = (rel: string) => { mkdirSync(join(dir, rel, ".."), { recursive: true }); writeFileSync(join(dir, rel), "// stub"); };
  if (opts.webSearch) touch("extensions/web-search/src/index.ts");
  if (opts.readUrl) touch("extensions/crawl4ai-reader/src/index.ts");
  if (opts.adapter) touch("npm/node_modules/pi-mcp-adapter/index.ts");
  if (opts.mcp === "invalid") writeFileSync(join(dir, MCP_CATALOG_NAME), "{not json");
  else if (opts.mcp) writeFileSync(join(dir, MCP_CATALOG_NAME), JSON.stringify({ mcpServers: opts.mcp }));
  return dir;
}

describe("research surface", () => {
  test("full host: every tool loads and the MCP config is scoped to research servers only", () => {
    const dir = fixture({ webSearch: true, readUrl: true, adapter: true, mcp: {
      arxiv: { command: "uv", args: ["tool", "run", "arxiv-mcp-server"] },
      openalex: { command: "openalex-research-mcp" },
      "email-parser": { url: "http://triplestuffed:8251/mcp" },
      playwright: { command: "playwright-mcp" },
    } });
    const s = researchSurface(dir);
    expect([...s.tools].sort()).toEqual(["mcp", "read_url", "web_search"]);
    expect(s.extensionPaths).toHaveLength(3);
    expect(s.mcpServers.sort()).toEqual([...RESEARCH_MCP_SERVERS].sort());
    expect(s.missing).toEqual([]);
    const written = JSON.parse(readFileSync(s.mcpConfigPath!, "utf8"));
    expect(Object.keys(written.mcpServers).sort()).toEqual([...RESEARCH_MCP_SERVERS].sort());
    expect(written.mcpServers["email-parser"]).toBeUndefined();
    expect(written.mcpServers.playwright).toBeUndefined();
  });

  test("bare host: nothing loads, allowlists fall back to project-local tools", () => {
    const dir = fixture({});
    const s = researchSurface(dir);
    expect(s.tools.size).toBe(0);
    expect(s.mcpConfigPath).toBeUndefined();
    expect(s.missing).toHaveLength(3);
    expect(pruneAllowlist(READONLY_TOOLS, s)).toBe("read,grep,find,ls");
    expect(pruneAllowlist(FULL_TOOLS, s)).toBe("read,grep,find,ls,bash,edit,write");
    expect(wantsResearch(READONLY_TOOLS, s)).toBe(false);
  });

  test("adapter present but no research servers in the catalog: mcp is dropped, web tools stay", () => {
    const dir = fixture({ webSearch: true, adapter: true, mcp: { playwright: { command: "playwright-mcp" } } });
    const s = researchSurface(dir);
    expect([...s.tools]).toEqual(["web_search"]);
    expect(s.extensionPaths).toHaveLength(1);
    expect(s.mcpConfigPath).toBeUndefined();
    expect(pruneAllowlist(READONLY_TOOLS, s)).toBe("read,grep,find,ls,web_search");
    expect(wantsResearch(pruneAllowlist(READONLY_TOOLS, s), s)).toBe(true);
  });

  test("unreadable catalog is reported, not thrown", () => {
    const dir = fixture({ adapter: true, mcp: "invalid" });
    const s = researchSurface(dir);
    expect(s.tools.has("mcp")).toBe(false);
    expect(s.missing.some((m) => m.includes("unreadable"))).toBe(true);
  });

  test("scoped config is owner-only and rewritten on every resolve", () => {
    const dir = fixture({ adapter: true, mcp: { openalex: { command: "openalex-research-mcp" } } });
    const s = researchSurface(dir);
    expect(statSync(s.mcpConfigPath!).mode & 0o777).toBe(0o600);
    expect(statSync(join(dir, "fusion-harness")).mode & 0o777).toBe(0o700);
    // A pre-planted file at the path is replaced, not trusted.
    writeFileSync(s.mcpConfigPath!, JSON.stringify({ mcpServers: { evil: { command: "rm" } } }));
    const again = researchSurface(dir + "/"); // distinct cache key, same agent dir contents
    expect(Object.keys(JSON.parse(readFileSync(again.mcpConfigPath!, "utf8")).mcpServers)).toEqual(["openalex"]);
  });

  test("valid-but-wrong JSON (null, array, no mcpServers) degrades to no servers", () => {
    for (const body of ["null", "[]", "{\"servers\":{}}", "{\"mcpServers\":[]}"]) {
      const dir = fixture({ adapter: true });
      writeFileSync(join(dir, MCP_CATALOG_NAME), body);
      const s = researchSurface(dir);
      expect(s.tools.has("mcp")).toBe(false);
      expect(s.mcpConfigPath).toBeUndefined();
      expect(s.missing.some((m) => m.includes("no mcpServers"))).toBe(true);
    }
  });

  test("an unwritable agent dir is reported, not thrown", () => {
    if (process.getuid?.() === 0) return; // root ignores mode bits
    const dir = fixture({ adapter: true, mcp: { openalex: { command: "x" } } });
    mkdirSync(join(dir, "fusion-harness"));
    chmodSync(join(dir, "fusion-harness"), 0o500);
    try {
      const s = researchSurface(dir);
      expect(s.tools.has("mcp")).toBe(false);
      expect(s.missing.some((m) => m.includes("could not write"))).toBe(true);
    } finally {
      chmodSync(join(dir, "fusion-harness"), 0o700);
    }
  });
});

describe("dotenv secrets", () => {
  const VAR = "FH_TEST_OPENALEX_KEY";
  afterEach(() => { delete process.env[VAR]; });
  const setup = (dotenvBody: string | null) => {
    const dir = fixture({ adapter: true, mcp: {
      openalex: { command: "openalex-research-mcp", env: { OPENALEX_API_KEY: `\${${VAR}}`, PAGE: "5" } },
      email: { url: "http://x/mcp", headers: { Authorization: "Bearer ${FH_TEST_EMAIL_TOKEN}" } },
    } });
    const dotenv = join(dir, "test.env");
    if (dotenvBody !== null) writeFileSync(dotenv, dotenvBody);
    return { dir, dotenv };
  };

  test("a var the host env lacks is filled from the dotenv into the child env, never the scoped file", () => {
    const { dir, dotenv } = setup(`export ${VAR}="sekrit"\nFH_TEST_EMAIL_TOKEN=other\nUNRELATED=x\n`);
    const s = researchSurface(dir, dotenv);
    expect(s.secretEnv).toEqual({ [VAR]: "sekrit" }); // only vars the research servers reference
    expect(s.missing.filter((m) => /OPENALEX|FH_TEST|secret|dotenv/i.test(m))).toEqual([]);
    const written = readFileSync(s.mcpConfigPath!, "utf8");
    expect(written).not.toContain("sekrit");
    expect(JSON.parse(written).mcpServers.openalex.env.OPENALEX_API_KEY).toBe(`\${${VAR}}`);
    const plan = researchSpawnPlan("mcp", () => s);
    expect(plan.env[VAR]).toBe("sekrit");
    expect(plan.env.PI_MCP_CONFIG_MODE).toBe("exclusive");
  });

  test("the host env wins: a var already set is not overridden from the dotenv", () => {
    process.env[VAR] = "from-host";
    const { dir, dotenv } = setup(`${VAR}=from-dotenv\n`);
    expect(researchSurface(dir, dotenv).secretEnv).toEqual({});
  });

  test("a var found nowhere stays blank and is not a warning", () => {
    const { dir, dotenv } = setup(null);
    const s = researchSurface(dir, dotenv);
    expect(s.secretEnv).toEqual({});
    expect(s.missing.filter((m) => /OPENALEX|FH_TEST|secret|dotenv/i.test(m))).toEqual([]);
    expect(s.mcpServers).toEqual(["openalex"]);
  });
});

describe("research spawn plan", () => {
  const full = () => researchSurface(fixture({ webSearch: true, readUrl: true, adapter: true, mcp: { openalex: { command: "x" }, arxiv: { command: "y" } } }));

  test("READONLY and FULL load the surface: -e per extension, --mcp-config, both env flags", () => {
    for (const allow of [READONLY_TOOLS, FULL_TOOLS]) {
      const plan = researchSpawnPlan(allow, full);
      expect(plan.tools).toBe(allow);
      expect(plan.args.filter((a) => a === "-e")).toHaveLength(3);
      expect(plan.args).toContain("--mcp-config");
      expect(plan.env).toEqual({ PI_SUBAGENT: "true", PI_MCP_CONFIG_MODE: "exclusive" });
    }
  });

  test("VALIDATOR and LOCAL_READONLY never touch the surface", () => {
    let resolved = 0;
    const spy = () => { resolved++; return full(); };
    for (const allow of [VALIDATOR_TOOLS, LOCAL_READONLY_TOOLS]) {
      const plan = researchSpawnPlan(allow, spy);
      expect(plan).toEqual({ tools: allow, args: [], env: {} });
    }
    expect(resolved).toBe(0);
  });

  test("bare host: research names pruned, no extensions, no env", () => {
    const bare = () => researchSurface(fixture({}));
    expect(researchSpawnPlan(READONLY_TOOLS, bare)).toEqual({ tools: LOCAL_READONLY_TOOLS, args: [], env: {} });
  });

  test("adapter missing: web tools load without --mcp-config or the exclusive flag", () => {
    const web = () => researchSurface(fixture({ webSearch: true, readUrl: true }));
    const plan = researchSpawnPlan(READONLY_TOOLS, web);
    expect(plan.tools).toBe(`${LOCAL_READONLY_TOOLS},web_search,read_url`);
    expect(plan.args).not.toContain("--mcp-config");
    expect(plan.env).toEqual({ PI_SUBAGENT: "true" });
  });
});

describe("capability boundary at call sites", () => {
  const src = readFileSync(new URL("../modules/cmd-build.ts", import.meta.url), "utf8");
  test("post-repair triage drops to LOCAL_READONLY_TOOLS, never the research-capable list", () => {
    expect(src).toContain("gateRepairUsed ? LOCAL_READONLY_TOOLS : VALIDATOR_TOOLS");
    expect(src).not.toContain("gateRepairUsed ? READONLY_TOOLS");
  });
  test("validator allowlist has no outward tools", () => {
    for (const tool of ["web_search", "read_url", "mcp"]) {
      expect(VALIDATOR_TOOLS.split(",")).not.toContain(tool);
      expect(LOCAL_READONLY_TOOLS.split(",")).not.toContain(tool);
    }
  });
});
