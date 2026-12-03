import type { WorkflowSetupStep } from "@dokploy/server/db/schema";
import { quote } from "shell-quote";

export const ACT_VERSION = "0.2.89";
export const WORKFLOW_RUNS_PATH = "/etc/dokploy/workflows/runs";

// catthehacker images are the ones act recommends for GitHub-hosted runner compatibility.
export const DEFAULT_PLATFORM_IMAGES: Record<string, string> = {
	"ubuntu-latest": "catthehacker/ubuntu:act-latest",
	"ubuntu-24.04": "catthehacker/ubuntu:act-24.04",
	"ubuntu-22.04": "catthehacker/ubuntu:act-22.04",
	"ubuntu-20.04": "catthehacker/ubuntu:act-20.04",
	"self-hosted": "catthehacker/ubuntu:act-latest",
};

export type ActRunScriptInput = {
	runId: string;
	/** Authenticated clone URL; only used for the fetch and never left in the checkout. */
	cloneUrl: string;
	/** Token-free remote URL act reads to work out the repository. */
	remoteUrl: string;
	githubInstance?: string;
	sha: string;
	/** The ref the run was triggered for, e.g. refs/heads/main or refs/tags/v1. */
	ref: string;
	/** Checked out as a local branch when set; otherwise HEAD is detached at the commit. */
	branch?: string;
	event: string;
	workflowPath: string;
	/** Runs only this job and the jobs it needs. */
	targetJob?: string;
	/** Replaces the checked-out workflow file, e.g. to skip disabled jobs. */
	workflowOverride?: string;
	defaultBranch: string;
	actor: string;
	eventPayload: Record<string, unknown>;
	secrets: Record<string, string>;
	variables: Record<string, string>;
	inputs: Record<string, string>;
	/** Untrusted runs (fork pull requests) get no Docker socket inside job containers. */
	trusted: boolean;
	platformImages?: Record<string, string>;
	/** Where run directories are created; defaults to the workflow server path. */
	baseDir?: string;
	/**
	 * The machine's runner images and action cache are refreshed by Dokploy, so act uses them as they
	 * are instead of checking Docker Hub and GitHub for every job.
	 */
	managedCache?: boolean;
	/** Runs in the background while the repository is fetched; the run fails if it does. */
	prepareScript?: string;
	/** Remote actions to seed into act's cache while the repository is fetched (with `managedCache`). */
	seedActions?: string[];
	/** The machine's boot script already fetched the repository there (see `buildBootScript`). */
	bootDir?: string;
};

export type RepositoryCheckout = Pick<
	ActRunScriptInput,
	"cloneUrl" | "remoteUrl" | "sha" | "ref" | "branch"
>;

/** Printed by run scripts at setup milestones and turned into timings by the run recorder. */
export const SETUP_TIMING_PREFIX = "::dokploy-setup-timing::";

// The machine's clock is more precise than when the line reaches Dokploy; date has no %N on macOS,
// which the recorder detects and falls back from.
const setupTiming = (step: WorkflowSetupStep) =>
	`echo "${SETUP_TIMING_PREFIX}${step} $(date +%s.%N)"`;

export const runDirectory = (runId: string, baseDir = WORKFLOW_RUNS_PATH) =>
	`${baseDir}/${runId}`;

const toBase64 = (value: string) =>
	Buffer.from(value, "utf8").toString("base64");

/** Serializes values in the dotenv format act's --secret-file/--var-file/--input-file expect. */
export const toDotenv = (values: Record<string, string>) =>
	Object.entries(values)
		.map(([key, value]) => `${key}=${JSON.stringify(value)}`)
		.join("\n");

const writeFile = (path: string, content: string, mode = "600") =>
	`printf '%s' '${toBase64(content)}' | base64 -d > ${quote([path])} && chmod ${mode} ${quote([path])}`;

export const buildActArgs = (input: ActRunScriptInput, dir: string) => {
	const platforms = { ...DEFAULT_PLATFORM_IMAGES, ...input.platformImages };
	const args = [
		"act",
		input.event,
		"-W",
		input.workflowPath,
		"--eventpath",
		`${dir}/event.json`,
		"--secret-file",
		`${dir}/secrets.env`,
		"--var-file",
		`${dir}/vars.env`,
		"--input-file",
		`${dir}/inputs.env`,
		"--actor",
		input.actor,
		"--defaultbranch",
		input.defaultBranch,
		"--artifact-server-path",
		`${dir}/artifacts`,
		"--json",
		"--rm",
	];
	if (input.managedCache) {
		args.push("--pull=false");
		// Actions from a GitHub Enterprise instance aren't seeded, so act keeps fetching them itself.
		if (!input.githubInstance) args.push("--action-offline-mode");
	}
	if (input.targetJob) {
		args.push("-j", input.targetJob);
	}
	if (input.githubInstance) {
		args.push("--github-instance", input.githubInstance);
	}
	if (!input.trusted) {
		args.push("--container-daemon-socket", "-");
	}
	for (const [label, image] of Object.entries(platforms)) {
		args.push("-P", `${label}=${image}`);
	}
	return args;
};

/** Fetches the commit into the current (empty) directory and checks it out. */
// The ref the cache's commit lives at, in the cache and while it seeds a checkout.
const GIT_CACHE_REF = "refs/dokploy/cache";

/** Where a machine keeps the cached objects of a repository, keyed by its token-free remote URL. */
export const gitCacheDir = (cacheRoot: string, remoteUrl: string) => {
	const { host, pathname } = new URL(remoteUrl);
	return `${cacheRoot}/${host}${pathname.replace(/\.git$/, "")}.git`;
};

/**
 * Builds a shallow, single-pack copy of each repository's default branch, for checkouts to seed
 * from. A failed repository is skipped: its runs fetch everything, as without a cache.
 */
export const buildGitCacheScript = (
	cacheRoot: string,
	repositories: { remoteUrl: string; branch: string; token: string }[],
) => {
	const lines = [
		`rm -rf ${quote([cacheRoot])}`,
		`mkdir -p ${quote([cacheRoot])}`,
	];
	for (const { remoteUrl, branch, token } of repositories) {
		const dir = quote([gitCacheDir(cacheRoot, remoteUrl)]);
		// A header rather than a token in the URL, so neither the cache's config nor git's errors hold it.
		const auth = quote([
			`http.extraHeader=Authorization: Basic ${Buffer.from(`x-access-token:${token}`).toString("base64")}`,
		]);
		lines.push(
			`if git init -q --bare ${dir} \\`,
			// Into a ref: repack drops objects only FETCH_HEAD points at.
			`  && timeout 300 git -C ${dir} -c ${auth} fetch -q --depth 1 ${quote([remoteUrl, `+refs/heads/${branch}:${GIT_CACHE_REF}`])} \\`,
			`  && git -C ${dir} repack -a -d -q; then`,
			`  echo ${quote([`Cached ${remoteUrl.replace(/^https:\/\//, "")}`])}`,
			"else",
			`  rm -rf ${dir}`,
			`  echo ${quote([`Couldn't cache ${remoteUrl.replace(/^https:\/\//, "")}`])}`,
			"fi",
		);
	}
	return lines.join("\n");
};

/**
 * Gives a new repository the cache's objects and tells git it has the cache's commit, so the fetch
 * only transfers what changed since. Hard links, because act copies the checkout, objects and all,
 * into job containers, which alternates wouldn't survive.
 */
const seedFromGitCache = (cacheDir: string) => {
	const cache = quote([cacheDir]);
	return [
		`if [ -f ${cache}/shallow ] && cache_commit=$(git -C ${cache} rev-parse -q --verify ${GIT_CACHE_REF}); then`,
		`  for pack in ${cache}/objects/pack/pack-*; do ln "$pack" .git/objects/pack/ 2>/dev/null || cp "$pack" .git/objects/pack/; done`,
		`  cat ${cache}/shallow >> .git/shallow`,
		`  git update-ref ${GIT_CACHE_REF} "$cache_commit"`,
		"fi",
	];
};

const checkoutCommands = (input: RepositoryCheckout, cacheDir?: string) => [
	"git init -q",
	`git remote add origin ${quote([input.cloneUrl])}`,
	...(cacheDir ? seedFromGitCache(cacheDir) : []),
	`git fetch -q --depth 1 origin ${quote([input.sha])}`,
	...(cacheDir
		? [`git update-ref -d ${GIT_CACHE_REF} 2>/dev/null || true`]
		: []),
	// act copies the checkout into the job container without empty directories, and git
	// doesn't recognise a .git with no refs/ as a repository, so there has to be a ref file.
	...(input.branch
		? [`git checkout -q -B ${quote([input.branch])} FETCH_HEAD`]
		: [
				`git update-ref ${quote([input.ref])} FETCH_HEAD`,
				"git checkout -q FETCH_HEAD",
			]),
	`git remote set-url origin ${quote([input.remoteUrl])}`,
];

const BOOT_SCRIPT_PID = "pid";

/**
 * Work a Boat sandbox starts the moment it boots, before its runner has even claimed the run: the
 * checkout, and the Docker restart the snapshot needs. Each task leaves `<task>.log` and, once
 * done, `<task>.exit` in `bootDir` for the run script to wait on.
 */
export const buildBootScript = ({
	bootDir,
	checkout,
	prepareScript,
	gitCacheRoot,
}: {
	bootDir: string;
	checkout: RepositoryCheckout;
	prepareScript: string;
	/** Seeds the checkout from the repository's cache there, when the machine has one. */
	gitCacheRoot?: string;
}) => {
	const task = (name: string, script: string) => {
		const exitFile = quote([`${bootDir}/${name}.exit`]);
		return [
			"{",
			`  (\n${script}\n) > ${quote([`${bootDir}/${name}.log`])} 2>&1`,
			// Written whole, so a waiter never reads an empty exit code.
			`  echo $? > ${exitFile}.tmp && mv ${exitFile}.tmp ${exitFile}`,
			"} &",
		].join("\n");
	};
	return [
		// The script holds a clone token; bash has it open already.
		'rm -f "$0"',
		`mkdir -p ${quote([`${bootDir}/repo`])}`,
		task("docker", prepareScript),
		task(
			"checkout",
			[
				"set -e",
				`cd ${quote([`${bootDir}/repo`])}`,
				...checkoutCommands(
					checkout,
					gitCacheRoot && gitCacheDir(gitCacheRoot, checkout.remoteUrl),
				),
			].join("\n"),
		),
		"wait",
	].join("\n");
};

/** Starts the boot script in the background; its pid lets waiters tell a crashed boot from a slow one. */
export const startBootScriptCommands = (
	bootDir: string,
	scriptPath: string,
) => [
	`mkdir -p ${quote([bootDir])}`,
	`bash ${quote([scriptPath])} >/dev/null 2>&1 &`,
	`echo $! > ${quote([`${bootDir}/${BOOT_SCRIPT_PID}`])}`,
];

/** Waits for a boot task and prints its output; succeeds only if the task did. */
export const waitForBootTask = (bootDir: string, name: string) => {
	const exitFile = quote([`${bootDir}/${name}.exit`]);
	const pidFile = quote([`${bootDir}/${BOOT_SCRIPT_PID}`]);
	return [
		"boot_status=",
		"while :; do",
		`  if [ -f ${exitFile} ]; then cat ${quote([`${bootDir}/${name}.log`])}; boot_status=$(cat ${exitFile}); break; fi`,
		`  if ! kill -0 "$(cat ${pidFile} 2>/dev/null)" 2>/dev/null && [ ! -f ${exitFile} ]; then`,
		`    echo "The machine's boot script stopped before its ${name} step finished"; boot_status=1; break`,
		"  fi",
		"  sleep 0.1",
		"done",
		'[ "$boot_status" = 0 ]',
	].join("\n");
};

// A boot checkout that failed, or fetched something else, is replaced by a normal fetch.
const checkoutFromBoot = (
	input: RepositoryCheckout,
	bootDir: string,
	repoDir: string,
) => {
	const bootRepo = quote([`${bootDir}/repo`]);
	return [
		`if (\n${waitForBootTask(bootDir, "checkout")}\n) && [ "$(git -C ${bootRepo} rev-parse HEAD 2>/dev/null)" = ${quote([input.sha])} ] && rmdir ${quote([repoDir])} && mv ${bootRepo} ${quote([repoDir])}; then`,
		`  cd ${quote([repoDir])}`,
		`  echo "Fetched ${input.sha.slice(0, 7)} while the machine started"`,
		"else",
		// A fetch that failed partway leaves the clone token in the repository's config.
		`  rm -rf ${bootRepo}`,
		`  mkdir -p ${quote([repoDir])} && cd ${quote([repoDir])}`,
		`  echo "Fetching ${input.sha.slice(0, 7)} again"`,
		...checkoutCommands(input).map((command) => `  ${command}`),
		"fi",
	];
};

export const buildActRunScript = (input: ActRunScriptInput) => {
	const dir = runDirectory(input.runId, input.baseDir);
	const repoDir = `${dir}/repo`;
	const backgroundTasks = [
		input.prepareScript,
		// act clones actions from a GitHub Enterprise instance under a different URL than the seeds'.
		input.managedCache && !input.githubInstance && input.seedActions?.length
			? buildSeedActionsScript(input.seedActions)
			: undefined,
	].filter((task) => task !== undefined);
	return [
		"set -e",
		`if ! command -v act >/dev/null 2>&1; then echo "act is not installed on this server. Run Setup Server from the server settings to install it." >&2; exit 127; fi`,
		`rm -rf ${quote([dir])} && mkdir -p ${quote([repoDir])} && chmod 700 ${quote([dir])}`,
		...backgroundTasks.flatMap((task, index) => [
			`(\n${task}\n) > ${quote([`${dir}/background-${index}.log`])} 2>&1 &`,
			`BACKGROUND_${index}=$!`,
		]),
		...(input.bootDir
			? checkoutFromBoot(input, input.bootDir, repoDir)
			: [
					`cd ${quote([repoDir])}`,
					`echo "Fetching ${input.sha.slice(0, 7)}"`,
					...checkoutCommands(input),
				]),
		setupTiming("repository_ready"),
		...backgroundTasks.flatMap((_, index) => {
			const log = quote([`${dir}/background-${index}.log`]);
			return [
				`if ! wait $BACKGROUND_${index}; then cat ${log} >&2; echo "Preparing the machine failed" >&2; exit 1; fi`,
				`cat ${log}`,
			];
		}),
		...(backgroundTasks.length > 0 ? [setupTiming("machine_prepared")] : []),
		...(input.workflowOverride === undefined
			? []
			: [
					writeFile(
						`${repoDir}/${input.workflowPath}`,
						input.workflowOverride,
						"644",
					),
				]),
		writeFile(`${dir}/event.json`, JSON.stringify(input.eventPayload)),
		writeFile(`${dir}/secrets.env`, toDotenv(input.secrets)),
		writeFile(`${dir}/vars.env`, toDotenv(input.variables)),
		writeFile(`${dir}/inputs.env`, toDotenv(input.inputs)),
		`if [ -f ${quote([`${dir}/cancelled`])} ]; then echo "The run was cancelled before act started" >&2; exit 130; fi`,
		"set +e",
		setupTiming("act_started"),
		`${quote(buildActArgs(input, dir))} &`,
		"ACT_PID=$!",
		`echo $ACT_PID > ${quote([`${dir}/act.pid`])}`,
		"wait $ACT_PID",
		"ACT_EXIT=$?",
		`rm -f ${quote([`${dir}/secrets.env`])}`,
		"exit $ACT_EXIT",
	].join("\n");
};

/** Stops a running act process; act cancels its jobs and removes their containers on SIGTERM. */
export const buildActCancelScript = (runId: string, baseDir?: string) => {
	const dir = runDirectory(runId, baseDir);
	const pidFile = `${dir}/act.pid`;
	return [
		// Stops a run that is still preparing; the run script checks for it before starting act.
		`[ -d ${quote([dir])} ] && touch ${quote([`${dir}/cancelled`])}`,
		`if [ -f ${quote([pidFile])} ]; then`,
		`  PID=$(cat ${quote([pidFile])})`,
		"  kill -TERM $PID 2>/dev/null || true",
		"  for i in $(seq 1 15); do kill -0 $PID 2>/dev/null || exit 0; sleep 1; done",
		"  kill -KILL $PID 2>/dev/null || true",
		"fi",
	].join("\n");
};

// The two newest major versions of widely used actions, so most `uses:` steps start from the cache.
// actions/checkout isn't here: act copies the local checkout instead of cloning it.
export const WARM_ACTIONS = [
	"actions/setup-node@v6",
	"actions/setup-node@v7",
	"actions/setup-python@v6",
	"actions/setup-python@v7",
	"actions/setup-go@v6",
	"actions/setup-go@v7",
	"actions/setup-java@v5",
	"actions/setup-java@v6",
	"actions/cache@v5",
	"actions/cache@v6",
	"actions/upload-artifact@v6",
	"actions/upload-artifact@v7",
	"actions/download-artifact@v7",
	"actions/download-artifact@v8",
	"actions/github-script@v9",
	"pnpm/action-setup@v6",
	"oven-sh/setup-bun@v2",
	"docker/setup-buildx-action@v3",
	"docker/setup-buildx-action@v4",
	"docker/setup-qemu-action@v3",
	"docker/setup-qemu-action@v4",
	"docker/login-action@v3",
	"docker/login-action@v4",
	"docker/metadata-action@v5",
	"docker/metadata-action@v6",
	"docker/build-push-action@v6",
	"docker/build-push-action@v7",
];

// act's own name for an action's cache directory (safeFilename in pkg/runner/step_action_remote.go).
const actionCacheDirName = (uses: string) => uses.replace(/[<>:"/\\|?*]/g, "-");

/**
 * Seeds act's action cache with shallow clones of the given `owner/repo[/path]@ref` actions,
 * skipping ones already there. With --action-offline-mode act uses an existing clone as is, and a
 * shallow one is a few MB where act's own clone pulls the whole history (around 100MB). act only
 * reuses a clone whose origin is exactly https://github.com/owner/repo, and resolves a ref as a
 * tag, then a remote branch, then a commit, which is what `clone --branch` and a fetch by SHA leave.
 */
// act in offline mode never fetches a cached action again, so actions that follow a branch are
// re-cloned on every run. Version tags are refreshed with the weekly cache refresh.
const isBranchRef = (ref: string) =>
	!/^[0-9a-f]{40}$/.test(ref) && !/^v?\d+(\.\d+)*$/.test(ref);

export const buildSeedActionsScript = (actions: string[]) => {
	const lines = [
		'ACT_CACHE="${XDG_CACHE_HOME:-$HOME/.cache}/act"',
		'mkdir -p "$ACT_CACHE"',
		"seed_action() {",
		'  dir="$ACT_CACHE/$1"',
		'  [ -e "$dir" ] && [ "$5" != refresh ] && return 0',
		'  tmp="$dir.seeding.$$"',
		'  rm -rf "$tmp"',
		'  if printf "%s" "$2" | grep -Eq "^[0-9a-f]{40}$"; then',
		'    git init -q "$tmp" && git -C "$tmp" remote add origin "$3" && timeout 120 git -C "$tmp" fetch -q --depth 1 origin "$2" && git -C "$tmp" -c advice.detachedHead=false checkout -q FETCH_HEAD',
		"  else",
		'    timeout 120 git clone -q -c advice.detachedHead=false --depth 1 --branch "$2" "$3" "$tmp"',
		// -T refuses to move the clone inside a directory another run created in the meantime.
		'  fi >/dev/null 2>&1 && { [ "$5" != refresh ] || rm -rf "$dir"; } && mv -T "$tmp" "$dir" 2>/dev/null && return 0',
		'  rm -rf "$tmp"',
		'  [ -e "$dir" ] && return 0',
		'  echo "Couldn\'t cache $4"',
		"}",
	];
	for (const uses of new Set(actions)) {
		const match = uses.match(/^([^/@]+)\/([^/@]+)(?:\/[^@]*)?@(.+)$/);
		if (!match) continue;
		const [, owner, repository, ref] = match;
		lines.push(
			`seed_action ${quote([actionCacheDirName(uses), ref!, `https://github.com/${owner}/${repository}`, uses, isBranchRef(ref!) ? "refresh" : "keep"])} &`,
		);
	}
	lines.push("wait");
	return lines.join("\n");
};

export const buildWarmActionCacheScript = () =>
	buildSeedActionsScript(WARM_ACTIONS);

/**
 * Runs with `managedCache` skip act's own freshness checks, so workflow servers re-pull their
 * runner images and rebuild the action cache on a schedule instead.
 */
export const buildRefreshRunnerCacheScript = () =>
	[
		"set -u",
		"for image in $(docker images catthehacker/ubuntu --format '{{.Repository}}:{{.Tag}}' | grep -v '<none>'); do",
		`  old=$(docker image inspect --format '{{.Id}}' "$image")`,
		'  timeout 900 docker pull -q "$image" >/dev/null || { echo "Couldn\'t pull $image"; continue; }',
		// The old image would otherwise stay on disk untagged, gigabytes a week.
		`  [ "$old" = "$(docker image inspect --format '{{.Id}}' "$image")" ] || docker rmi "$old" >/dev/null 2>&1 || true`,
		"done",
		'rm -rf "${XDG_CACHE_HOME:-$HOME/.cache}/act"',
		buildWarmActionCacheScript(),
	].join("\n");

export const buildActCleanupScript = (runId: string, baseDir?: string) =>
	`rm -rf ${quote([runDirectory(runId, baseDir)])}`;
