import { describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";

const REPO_ROOT = path.resolve(import.meta.dir, "../../..");
const BTW_BRANCH_TEST = path.join(import.meta.dir, "agent-session-btw-branch.test.ts");
const ASIDE_DELIVERY_TEST = path.join(import.meta.dir, "agent-session-aside-delivery.test.ts");
const PAIR_PATTERN = "while user bash work is still running|an aside delivered mid-run";

describe("AgentSession btw branch and aside delivery isolation", () => {
	it("does not leak host disabledProviders from btw user bash into aside delivery", async () => {
		const scratchRoot = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "omp-btw-aside-isolation-")));
		const agentDir = path.join(scratchRoot, "agent");
		await Bun.write(path.join(agentDir, "config.yml"), "disabledProviders:\n  - openai\n");

		const child = Bun.spawn(
			[process.execPath, "--no-env-file", "test", BTW_BRANCH_TEST, ASIDE_DELIVERY_TEST, "--test-name-pattern", PAIR_PATTERN],
			{
				cwd: REPO_ROOT,
				env: {
					HOME: scratchRoot,
					USERPROFILE: scratchRoot,
					PI_CODING_AGENT_DIR: agentDir,
					XDG_CONFIG_HOME: path.join(scratchRoot, "config"),
					XDG_DATA_HOME: path.join(scratchRoot, "data"),
					XDG_STATE_HOME: path.join(scratchRoot, "state"),
					XDG_CACHE_HOME: path.join(scratchRoot, "cache"),
					TMPDIR: scratchRoot,
					PATH: process.env.PATH ?? "/usr/bin:/bin",
					BUN_OPTIONS: "",
				},
				stdin: "ignore",
				stdout: "pipe",
				stderr: "pipe",
			},
		);
		const timeout = setTimeout(() => child.kill("SIGKILL"), 60_000);
		try {
			const [stdout, stderr, exitCode] = await Promise.all([
				new Response(child.stdout as ReadableStream<Uint8Array>).text(),
				new Response(child.stderr as ReadableStream<Uint8Array>).text(),
				child.exited,
			]);
			const output = `${stdout}\n${stderr}`;
			const btwIndex = output.indexOf("agent-session-btw-branch.test.ts");
			const asideIndex = output.indexOf("agent-session-aside-delivery.test.ts");
			expect(btwIndex).toBeGreaterThanOrEqual(0);
			expect(asideIndex).toBeGreaterThan(btwIndex);
			expect(output).not.toContain("No API key found for openai.");
			expect(exitCode, output).toBe(0);
		} finally {
			clearTimeout(timeout);
			if (child.exitCode === null) child.kill("SIGKILL");
			await child.exited;
			await fs.rm(scratchRoot, { recursive: true, force: true });
		}
	}, 60_000);
});
