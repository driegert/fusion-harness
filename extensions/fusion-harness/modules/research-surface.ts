/**
 * research-surface.ts — the outward-facing tools a child may load.
 *
 * Children spawn with --no-extensions (recursion guard), so nothing from the host's
 * extension set is visible unless the harness names it with an explicit `-e`. This
 * module resolves, once per process, which RESEARCH_TOOL_ENTRIES exist under the pi
 * agent dir and writes a scoped MCP config (under the agent dir) holding only RESEARCH_MCP_SERVERS. The
 * child gets that file via --mcp-config plus PI_MCP_CONFIG_MODE=exclusive, so the
 * adapter reads NO other config layer — the host's email/calendar/browser servers
 * never reach a slot model.
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { RESEARCH_MCP_SERVERS, RESEARCH_TOOL_ENTRIES } from "./runtime.ts";

export interface ResearchSurface {
	tools: Set<string>; // research tool names actually loadable on this host
	extensionPaths: string[]; // `-e` targets, one per loadable tool
	mcpConfigPath?: string; // scoped exclusive config; undefined when the adapter or every server is missing
	mcpServers: string[]; // servers that made it into mcpConfigPath
	missing: string[]; // human-readable notes for anything skipped
}

export function piAgentDir(): string {
	return process.env.PI_CODING_AGENT_DIR?.trim() || path.join(os.homedir(), ".pi", "agent");
}

const cache = new Map<string, ResearchSurface>(); // keyed by agent dir — tests point at fixtures

/** Resolve the loadable research surface for an agent dir (cached per process). */
export function researchSurface(agentDir: string = piAgentDir()): ResearchSurface {
	const hit = cache.get(agentDir);
	if (hit) return hit;
	const surface: ResearchSurface = { tools: new Set(), extensionPaths: [], mcpServers: [], missing: [] };

	for (const { tool, entry } of RESEARCH_TOOL_ENTRIES) {
		const candidate = path.join(agentDir, entry);
		if (fs.existsSync(candidate)) {
			surface.tools.add(tool);
			surface.extensionPaths.push(candidate);
		} else {
			surface.missing.push(`${tool}: ${candidate} not found`);
		}
	}

	if (surface.tools.has("mcp")) {
		const scoped = scopedMcpConfig(agentDir, surface.missing);
		if (scoped) {
			surface.mcpConfigPath = scoped.path;
			surface.mcpServers = scoped.servers;
		} else {
			// The adapter would load with zero servers — pointless, and the `mcp` tool
			// would just report an empty catalog. Drop it from the allowlist instead.
			surface.tools.delete("mcp");
			surface.extensionPaths = surface.extensionPaths.filter((p) => !p.endsWith(path.join("pi-mcp-adapter", "index.ts")));
		}
	}

	cache.set(agentDir, surface);
	return surface;
}

/**
 * Filter the host's mcp.json down to RESEARCH_MCP_SERVERS and write it to a temp file.
 * The host file is the single source of truth (command, args, storage paths); this
 * never invents a server definition.
 */
function scopedMcpConfig(agentDir: string, missing: string[]): { path: string; servers: string[] } | undefined {
	const hostPath = path.join(agentDir, "mcp.json");
	let parsed: unknown;
	try {
		parsed = JSON.parse(fs.readFileSync(hostPath, "utf8"));
	} catch (error) {
		missing.push(`mcp: ${hostPath} unreadable (${error instanceof Error ? error.message : String(error)})`);
		return undefined;
	}
	// Valid JSON is not a valid config: `null`, an array, or a missing mcpServers map must
	// degrade to "no servers", never throw into a spawn or the boot renderer.
	const hostServers = isRecord(parsed) && isRecord(parsed.mcpServers) ? parsed.mcpServers : undefined;
	if (!hostServers) {
		missing.push(`mcp: ${hostPath} has no mcpServers object`);
		return undefined;
	}
	const servers: Record<string, unknown> = {};
	for (const name of RESEARCH_MCP_SERVERS) {
		const definition = hostServers[name];
		if (isRecord(definition)) servers[name] = definition;
		else missing.push(`mcp: server "${name}" not defined in ${hostPath}`);
	}
	const names = Object.keys(servers);
	if (names.length === 0) return undefined;

	// This file names commands the adapter will EXECUTE, so it lives under the user-owned
	// agent dir (never a shared tmpdir), is owner-only, and is rewritten on every resolve
	// (a pre-planted file is never trusted). The write is atomic — a private temp name then
	// rename — so two host sessions resolving at once can't race each other into EEXIST
	// or a torn read by a child that is just starting.
	const dir = path.join(agentDir, "fusion-harness");
	const filePath = path.join(dir, "mcp.research.json");
	const tmpPath = path.join(dir, `.mcp.research.${process.pid}.${Date.now()}.tmp`);
	try {
		fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
		fs.writeFileSync(tmpPath, JSON.stringify({ mcpServers: servers }, null, 2), { mode: 0o600, flag: "wx" });
		fs.renameSync(tmpPath, filePath);
	} catch (error) {
		fs.rmSync(tmpPath, { force: true });
		missing.push(`mcp: could not write ${filePath} (${error instanceof Error ? error.message : String(error)})`);
		return undefined;
	}
	return { path: filePath, servers: names };
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Does this allowlist name any research tool at all? (Cheap, no filesystem — gates surface resolution.) */
export function namesResearch(tools: string): boolean {
	const research = new Set(RESEARCH_TOOL_ENTRIES.map((e) => e.tool));
	return tools.split(",").some((t) => research.has(t.trim()));
}

/** Strip research tools this host cannot load from a comma-separated allowlist. */
export function pruneAllowlist(tools: string, surface: ResearchSurface): string {
	const research = new Set(RESEARCH_TOOL_ENTRIES.map((e) => e.tool));
	return tools
		.split(",")
		.map((t) => t.trim())
		.filter((t) => t && (!research.has(t) || surface.tools.has(t)))
		.join(",");
}

/** True when the allowlist names at least one loadable research tool. */
export function wantsResearch(tools: string, surface: ResearchSurface): boolean {
	return tools.split(",").some((t) => surface.tools.has(t.trim()));
}

export interface ResearchSpawnPlan {
	tools: string; // final --tools allowlist
	args: string[]; // extra pi args (-e …, --mcp-config …)
	env: Record<string, string>; // extra env for the child
}

/**
 * Pure: what a child with this allowlist gets. An allowlist naming no research tool
 * (validator, triage, "none") never touches the surface and never loads an extension.
 */
export function researchSpawnPlan(tools: string, resolve: () => ResearchSurface = researchSurface): ResearchSpawnPlan {
	if (!namesResearch(tools)) return { tools, args: [], env: {} };
	const surface = resolve();
	const pruned = pruneAllowlist(tools, surface);
	if (!wantsResearch(pruned, surface)) return { tools: pruned, args: [], env: {} };
	const args: string[] = [];
	for (const extensionPath of surface.extensionPaths) args.push("-e", extensionPath);
	// The host's web-search extension registers only inside subagent processes (it is
	// delegated, never run in the host's own context). A fusion child IS such a process.
	const env: Record<string, string> = { PI_SUBAGENT: "true" };
	if (surface.mcpConfigPath) {
		args.push("--mcp-config", surface.mcpConfigPath);
		// Exclusive: the adapter reads ONLY --mcp-config — no merge with the host's
		// ~/.pi/agent/mcp.json, so its non-research servers never reach a child.
		env.PI_MCP_CONFIG_MODE = "exclusive";
	}
	return { tools: pruned, args, env };
}
