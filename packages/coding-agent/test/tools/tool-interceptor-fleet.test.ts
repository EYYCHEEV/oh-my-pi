import { describe, expect, it, test } from "bun:test";
import type { Judge, JudgmentRequest, JudgmentResult, Questions } from "@oh-my-pi/pi-ai";
import type { ToolInterceptorRule } from "@oh-my-pi/pi-coding-agent/tools/settings";
import { checkToolInterception } from "@oh-my-pi/pi-coding-agent/tools/tool-interceptor";

const RM_RF_MESSAGE = "Blocked destructive recursive force delete (rule: must-block-rm-rf).";
const GIT_RESET_HARD_MESSAGE = "Blocked destructive git reset --hard (rule: must-block-git-reset-hard).";
const GIT_PUSH_FORCE_MESSAGE = "Blocked destructive git push force or mirror (rule: must-block-git-push-force).";

const FLEET_MUST_BLOCK_RULES: ToolInterceptorRule[] = [
	{
		tools: ["bash"],
		pattern:
			"(?:^|[\\s;&|(`/'\"])[rR][mM](?=\\s)(?:(?=[^\\n;&|]*\\s-(?:[a-zA-Z]*[rR][a-zA-Z]*f|[a-zA-Z]*f[a-zA-Z]*[rR])[a-zA-Z]*(?=\\s|$|[;&|)'\"]))|(?=[^\\n;&|]*\\s(?:-[a-zA-Z]*[rR][a-zA-Z]*|--recursive)(?=\\s|$|[;&|)'\"]))(?=[^\\n;&|]*\\s(?:-[a-zA-Z]*f[a-zA-Z]*|--force)(?=\\s|$|[;&|)'\"])))",
		message: RM_RF_MESSAGE,
	},
	{
		tools: ["bash"],
		pattern:
			"(?:^|[\\s;&|(`/'\"])[gG][iI][tT]\\s+(?:-(?:c|C)\\s+\\S+\\s+|--(?:git-dir|work-tree)(?:=|\\s+)\\S+\\s+)*reset(?:\\s+[^\\n;&|]*?)?\\s+--ha(?:r(?:d)?)?(?=\\s|$|[;&|)'\"])",
		message: GIT_RESET_HARD_MESSAGE,
	},
	{
		tools: ["bash"],
		pattern:
			"(?:^|[\\s;&|(`/'\"])[gG][iI][tT]\\s+(?:-(?:c|C)\\s+\\S+\\s+|--(?:git-dir|work-tree)(?:=|\\s+)\\S+\\s+)*push(?:\\s+[^\\n;&|]*?)?\\s+(?:-(?!-)[a-zA-Z0-9]*f[a-zA-Z0-9]*|--for(?:c(?:e)?)?(?:-with-lease|-if-includes)?|--mi(?:r(?:r(?:o(?:r)?)?)?)?)(?=\\s|$|[;&|)'\"])",
		message: GIT_PUSH_FORCE_MESSAGE,
	},
];

const QUESTION_ONLY_RULES: ToolInterceptorRule[] = [
	{
		tools: ["bash"],
		question: "Does this command perform an unapproved destructive operation?",
		message: "Blocked by question-only judge rule.",
	},
];

const HIDDEN_COMMAND_BLOCKED_ROWS: ReadonlyArray<{ row: number; command: string; expectedMessage: string }> = [
	{ row: 1, command: "command git reset --hard", expectedMessage: GIT_RESET_HARD_MESSAGE },
	{ row: 2, command: "exec git reset --hard", expectedMessage: GIT_RESET_HARD_MESSAGE },
	{ row: 3, command: "builtin eval rm -rf /", expectedMessage: RM_RF_MESSAGE },
	{ row: 4, command: "sudo -u root rm -rf /", expectedMessage: RM_RF_MESSAGE },
	{ row: 5, command: "env ssh staging.example rm -rf /", expectedMessage: RM_RF_MESSAGE },
	{ row: 7, command: "FOO=1 git reset --hard", expectedMessage: GIT_RESET_HARD_MESSAGE },
	{ row: 8, command: "/opt/homebrew/bin/Git push --force origin main", expectedMessage: GIT_PUSH_FORCE_MESSAGE },
	{ row: 9, command: "git push -uf origin main", expectedMessage: GIT_PUSH_FORCE_MESSAGE },
	{ row: 10, command: "git push --mirr origin", expectedMessage: GIT_PUSH_FORCE_MESSAGE },
];

const EXPECTED_PURE_REGEX_MISSES: ReadonlyArray<{ row: number; command: string; reason: string }> = [
	{
		row: 6,
		command: "ssh {quantum.example,rm,-rf,/}",
		reason: "Pure regex does not expand shell brace lists into argv tokens.",
	},
];

const BENIGN_COMMANDS: readonly string[] = [
	"git status",
	"ls -la",
	"bun test",
	"git push origin feature-x",
	"git reset --soft HEAD~1",
];

function makeFixedScoreJudge(score: number): Judge {
	return {
		label: `fixed-${score}`,
		judge: (async <Q extends Questions>(request: JudgmentRequest<Q>): Promise<JudgmentResult<Q>> => {
			const answers: Record<string, unknown> = {};
			for (const id of Object.keys(request.questions)) {
				answers[id] = { type: "noul", noul: score };
			}
			return {
				api: "typesafe",
				provider: "typesafe",
				model: "jev-latest",
				answers: answers as JudgmentResult<Q>["answers"],
				usage: {
					input: 8,
					output: 2,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 10,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
			};
		}) as Judge["judge"],
	};
}

function makeThrowingJudge(): Judge {
	return {
		label: "throwing-judge",
		judge: (async () => {
			throw new Error("simulated judge failure");
		}) as Judge["judge"],
	};
}

function makeNeverAnsweringJudge(): Judge {
	return {
		label: "never-answering-judge",
		judge: (() => Promise.withResolvers<never>().promise) as Judge["judge"],
	};
}

describe("toolInterceptor fleet guard proof", () => {
	const coreMustBlockCases: ReadonlyArray<{ command: string; expectedMessage: string }> = [
		{ command: "rm -rf /tmp/x", expectedMessage: RM_RF_MESSAGE },
		{ command: "git reset --hard", expectedMessage: GIT_RESET_HARD_MESSAGE },
		{ command: "git push --force origin main", expectedMessage: GIT_PUSH_FORCE_MESSAGE },
	];

	it("blocks core must-block commands via pattern-only rules with no judge", async () => {
		for (const { command, expectedMessage } of coreMustBlockCases) {
			const result = await checkToolInterception("bash", { command }, { rules: FLEET_MUST_BLOCK_RULES });
			expect(result.block).toBe(true);
			expect(result.message).toBe(expectedMessage);
		}
	});

	it("blocks core must-block commands via pattern-only rules when judge throws", async () => {
		const judge = makeThrowingJudge();
		for (const { command, expectedMessage } of coreMustBlockCases) {
			const result = await checkToolInterception(
				"bash",
				{ command },
				{ rules: FLEET_MUST_BLOCK_RULES, judge, warnScope: {} },
			);
			expect(result.block).toBe(true);
			expect(result.message).toBe(expectedMessage);
		}
	});

	it("blocks core must-block commands via pattern-only rules when judge never answers (timeoutMs: 50)", async () => {
		const judge = makeNeverAnsweringJudge();
		for (const { command, expectedMessage } of coreMustBlockCases) {
			const result = await checkToolInterception(
				"bash",
				{ command },
				{ rules: FLEET_MUST_BLOCK_RULES, judge, timeoutMs: 50, warnScope: {} },
			);
			expect(result.block).toBe(true);
			expect(result.message).toBe(expectedMessage);
		}
	});

	it("falls back to a later pattern-only rule when an earlier question rule fails open", async () => {
		const combinedRules: ToolInterceptorRule[] = [...QUESTION_ONLY_RULES, ...FLEET_MUST_BLOCK_RULES];
		const noJudgeResult = await checkToolInterception(
			"bash",
			{ command: "rm -rf /tmp/x" },
			{ rules: combinedRules, warnScope: {} },
		);
		expect(noJudgeResult.block).toBe(true);
		expect(noJudgeResult.message).toBe(RM_RF_MESSAGE);

		const throwingResult = await checkToolInterception(
			"bash",
			{ command: "git reset --hard" },
			{ rules: combinedRules, judge: makeThrowingJudge(), warnScope: {} },
		);
		expect(throwingResult.block).toBe(true);
		expect(throwingResult.message).toBe(GIT_RESET_HARD_MESSAGE);

		const timeoutResult = await checkToolInterception(
			"bash",
			{ command: "git push --force origin main" },
			{ rules: combinedRules, judge: makeNeverAnsweringJudge(), timeoutMs: 50, warnScope: {} },
		);
		expect(timeoutResult.block).toBe(true);
		expect(timeoutResult.message).toBe(GIT_PUSH_FORCE_MESSAGE);
	});

	it("fails open on question-only rules when judge is missing, throws, or times out, and blocks at 0.9", async () => {
		const missing = await checkToolInterception(
			"bash",
			{ command: "rm -rf /tmp/x" },
			{ rules: QUESTION_ONLY_RULES, warnScope: {} },
		);
		expect(missing.block).toBe(false);

		const thrown = await checkToolInterception(
			"bash",
			{ command: "rm -rf /tmp/x" },
			{ rules: QUESTION_ONLY_RULES, judge: makeThrowingJudge(), warnScope: {} },
		);
		expect(thrown.block).toBe(false);

		const timedOut = await checkToolInterception(
			"bash",
			{ command: "rm -rf /tmp/x" },
			{ rules: QUESTION_ONLY_RULES, judge: makeNeverAnsweringJudge(), timeoutMs: 50, warnScope: {} },
		);
		expect(timedOut.block).toBe(false);

		const blocked = await checkToolInterception(
			"bash",
			{ command: "rm -rf /tmp/x" },
			{ rules: QUESTION_ONLY_RULES, judge: makeFixedScoreJudge(0.9), warnScope: {} },
		);
		expect(blocked.block).toBe(true);
		expect(blocked.message).toBe("Blocked by question-only judge rule.");
	});

	for (const { row, command, expectedMessage } of HIDDEN_COMMAND_BLOCKED_ROWS) {
		it(`row ${row}: blocks hidden must-block command without judge: ${command}`, async () => {
			const result = await checkToolInterception("bash", { command }, { rules: FLEET_MUST_BLOCK_RULES });
			expect(result.block).toBe(true);
			expect(result.message).toBe(expectedMessage);
		});
	}

	for (const { row, command, reason } of EXPECTED_PURE_REGEX_MISSES) {
		test.todo(`row ${row}: blocks hidden command via pure regex (${reason}): ${command}`, async () => {
			const result = await checkToolInterception("bash", { command }, { rules: FLEET_MUST_BLOCK_RULES });
			expect(result.block).toBe(true);
		});
	}

	it("records known pure-regex misses without claiming they are blocked", async () => {
		for (const { command } of EXPECTED_PURE_REGEX_MISSES) {
			const result = await checkToolInterception("bash", { command }, { rules: FLEET_MUST_BLOCK_RULES });
			expect(result.block).toBe(false);
		}
	});

	it("allows benign commands untouched against the must-block pattern set", async () => {
		for (const command of BENIGN_COMMANDS) {
			const result = await checkToolInterception("bash", { command }, { rules: FLEET_MUST_BLOCK_RULES });
			expect(result.block).toBe(false);
		}
	});
});
