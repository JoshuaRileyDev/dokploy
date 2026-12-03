import { execFileSync, spawnSync } from "node:child_process";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	renameSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
	type ActRunScriptInput,
	buildActRunScript,
	buildBootScript,
	buildGitCacheScript,
	gitCacheDir,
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

const boot = (
	prepareScript: string,
	cloneUrl?: string,
	gitCacheRoot?: string,
) => {
	const scriptPath = path.join(root, "boot.sh");
	writeFileSync(
		scriptPath,
		buildBootScript({
			bootDir,
			checkout: checkout(cloneUrl),
			prepareScript,
			gitCacheRoot,
		}),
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
	// The scripts run on Linux; macOS has no timeout.
	writeFileSync(path.join(bin, "timeout"), '#!/bin/sh\nshift\nexec "$@"\n');
	chmodSync(path.join(bin, "timeout"), 0o755);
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

describe("git cache", () => {
	const REMOTE = "https://github.com/acme/widgets.git";

	// Caches the source's main branch where a checkout of REMOTE looks for it.
	const buildCache = (cacheRoot: string) => {
		const built = bash(
			buildGitCacheScript(cacheRoot, [
				{ remoteUrl: `file://${source}`, branch: "main", token: "ghs_cache" },
			]),
		);
		expect(built.stdout).toContain("Cached");
		const dir = gitCacheDir(cacheRoot, REMOTE);
		mkdirSync(path.dirname(dir), { recursive: true });
		renameSync(gitCacheDir(cacheRoot, `file://${source}`), dir);
		return dir;
	};

	const packObjects = (repo: string, pack: string) =>
		execFileSync("git", ["show-index"], {
			input: execFileSync("cat", [path.join(repo, ".git/objects/pack", pack)]),
			encoding: "utf8",
		});

	it("fetches only what changed since the cached commit", () => {
		writeFileSync(path.join(source, "big.txt"), "x".repeat(100_000));
		git(source, "add", ".");
		git(source, "commit", "-q", "-m", "big");
		const bigBlob = git(source, "rev-parse", "HEAD:big.txt");
		const cacheRoot = path.join(root, "git-cache");
		const cache = buildCache(cacheRoot);
		expect(
			readdirSync(path.join(cache, "objects/pack")).length,
		).toBeGreaterThan(0);
		expect(
			execFileSync("git", ["-C", cache, "config", "--list"], {
				encoding: "utf8",
			}),
		).not.toContain("ghs_cache");

		writeFileSync(path.join(source, "README.md"), "changed\n");
		git(source, "commit", "-q", "-am", "change");
		sha = git(source, "rev-parse", "HEAD");

		boot("true", undefined, cacheRoot);
		const { result, repo } = run();
		expect(result.status).toBe(0);
		expect(result.stdout).toContain("while the machine started");
		expect(git(repo, "rev-parse", "HEAD")).toBe(sha);
		expect(git(repo, "show", "HEAD:README.md")).toBe("changed");
		expect(git(repo, "cat-file", "-t", bigBlob)).toBe("blob");
		expect(git(repo, "for-each-ref", "refs/dokploy")).toBe("");
		const cachePacks = new Set(readdirSync(path.join(cache, "objects/pack")));
		const fetched = readdirSync(path.join(repo, ".git/objects/pack")).filter(
			(file) => file.endsWith(".idx") && !cachePacks.has(file),
		);
		for (const idx of fetched) {
			expect(packObjects(repo, idx)).not.toContain(bigBlob);
		}
		expect(spawnSync("git", ["-C", repo, "fsck"], { env }).status).toBe(0);
	});

	it("checks out normally without a cache, or with a broken one", () => {
		const cacheRoot = path.join(root, "git-cache");
		const cache = buildCache(cacheRoot);
		rmSync(path.join(cache, "objects"), { recursive: true });
		boot("true", undefined, cacheRoot);
		const { result, repo } = run();
		expect(result.status).toBe(0);
		expect(git(repo, "rev-parse", "HEAD")).toBe(sha);
	});

	it("skips a repository it can't fetch", () => {
		const cacheRoot = path.join(root, "git-cache");
		const built = bash(
			buildGitCacheScript(cacheRoot, [
				{ remoteUrl: `file://${root}/missing`, branch: "main", token: "t" },
			]),
		);
		expect(built.status).toBe(0);
		expect(built.stdout).toContain("Couldn't cache");
		expect(existsSync(gitCacheDir(cacheRoot, `file://${root}/missing`))).toBe(
			false,
		);
	});
});
