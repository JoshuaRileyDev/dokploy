import { execFileSync, spawnSync } from "node:child_process";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
	type ActRunScriptInput,
	buildActRunScript,
	buildBootScript,
	type RepositoryCheckout,
	startBootScriptCommands,
	waitForBootTask,
} from "@dokploy/server/utils/workflows/act";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

let root: string;
let source: string;
let sha: string;
let bootDir: string;
let env: NodeJS.ProcessEnv;

const git = (cwd: string, ...args: string[]) =>
	execFileSync("git", args, { cwd, encoding: "utf8" }).trim();

const checkout = (cloneUrl = `file://${source}`): RepositoryCheckout => ({
	cloneUrl,
	remoteUrl: "https://github.com/acme/widgets.git",
	sha,
	ref: "refs/heads/main",
	branch: "main",
});

const bash = (script: string) =>
	spawnSync("bash", ["-c", script], { cwd: root, env, encoding: "utf8" });

const boot = (prepareScript: string, cloneUrl?: string) => {
	const scriptPath = path.join(root, "boot.sh");
	writeFileSync(
		scriptPath,
		buildBootScript({ bootDir, checkout: checkout(cloneUrl), prepareScript }),
	);
	const started = bash(startBootScriptCommands(bootDir, scriptPath).join("\n"));
	expect(started.status).toBe(0);
	return scriptPath;
};

const run = () => {
	const input: ActRunScriptInput = {
		...checkout(),
		runId: "run1",
		baseDir: path.join(root, "runs"),
		bootDir,
		prepareScript: waitForBootTask(bootDir, "docker"),
		event: "push",
		workflowPath: ".dokploy/workflows/ci.yml",
		defaultBranch: "main",
		actor: "octocat",
		eventPayload: {},
		secrets: {},
		variables: {},
		inputs: {},
		trusted: true,
	};
	return {
		result: bash(buildActRunScript(input)),
		repo: path.join(root, "runs", "run1", "repo"),
	};
};

beforeEach(() => {
	root = mkdtempSync(path.join(tmpdir(), "dokploy-boot-"));
	source = path.join(root, "source");
	bootDir = path.join(root, "boot");
	mkdirSync(source);
	git(source, "init", "-q", "-b", "main");
	git(source, "config", "user.email", "test@example.com");
	git(source, "config", "user.name", "Test");
	// GitHub serves any commit by SHA; a local repository has to be told to.
	git(source, "config", "uploadpack.allowAnySHA1InWant", "true");
	writeFileSync(path.join(source, "README.md"), "hello\n");
	git(source, "add", ".");
	git(source, "commit", "-q", "-m", "first");
	sha = git(source, "rev-parse", "HEAD");
	const bin = path.join(root, "bin");
	mkdirSync(bin);
	writeFileSync(path.join(bin, "act"), "#!/bin/sh\nexit 0\n");
	chmodSync(path.join(bin, "act"), 0o755);
	env = {
		...process.env,
		PATH: `${bin}:${process.env.PATH}`,
		GIT_CONFIG_GLOBAL: "/dev/null",
	};
});

afterEach(() => {
	rmSync(root, { recursive: true, force: true });
});

describe("boot-time checkout", () => {
	it("hands the run the checkout fetched while the machine booted", () => {
		const scriptPath = boot("echo Docker prepared");
		const { result, repo } = run();
		expect(result.status).toBe(0);
		expect(result.stdout).toContain("while the machine started");
		expect(result.stdout).toContain("Docker prepared");
		expect(result.stdout).not.toContain("again");
		expect(git(repo, "rev-parse", "HEAD")).toBe(sha);
		expect(git(repo, "rev-parse", "--abbrev-ref", "HEAD")).toBe("main");
		expect(git(repo, "remote", "get-url", "origin")).toBe(
			"https://github.com/acme/widgets.git",
		);
		// It held a clone token.
		expect(existsSync(scriptPath)).toBe(false);
	});

	it("fetches again when the boot checkout failed", () => {
		boot("true", `file://${path.join(root, "missing")}`);
		const { result, repo } = run();
		expect(result.status).toBe(0);
		expect(result.stdout).toContain("again");
		expect(git(repo, "rev-parse", "HEAD")).toBe(sha);
		expect(existsSync(path.join(bootDir, "repo"))).toBe(false);
	});

	it("fetches again, and fails on the Docker step, when the boot script never ran", () => {
		const { result } = run();
		expect(result.stdout + result.stderr).toContain(
			"boot script stopped before its docker step finished",
		);
		expect(result.stderr).toContain("Preparing the machine failed");
		expect(result.status).not.toBe(0);
	});

	it("fails the run when the boot Docker step fails", () => {
		boot("echo docker broke; exit 3");
		const { result } = run();
		expect(result.stderr).toContain("docker broke");
		expect(result.stderr).toContain("Preparing the machine failed");
		expect(result.status).not.toBe(0);
	});
});
