import { dirname, join } from "node:path";
import { paths } from "@dokploy/server/constants";
import {
	type Registry,
	safeDockerLoginCommand,
} from "@dokploy/server/services/registry";
import type { InferResultType } from "@dokploy/server/types/with";
import boxen from "boxen";
import { quote } from "shell-quote";
import { getRegistryTag } from "../cluster/upload";
import {
	applyComposeSlice,
	prepareComposeBudget,
} from "../docker/compose-budget";
import {
	addDomainToCompose,
	applyBuildPlatform,
	applyPrebuiltImages,
	hasBuildableServices,
	writeDomainsToCompose,
} from "../docker/domain";
import {
	applyResourceGuardToCompose,
	formatGuardMemory,
	getResourceGuardPolicy,
} from "../docker/resource-guard";
import type { ComposeSpecification } from "../docker/types";
import {
	encodeBase64,
	getEnvironmentVariablesObject,
	prepareEnvironmentVariables,
	prepareEnvironmentVariablesForFile,
} from "../docker/utils";
import { withResolvedVaultRefs } from "../vault";

export type ComposeNested = InferResultType<
	"compose",
	{
		environment: { with: { project: true } };
		mounts: true;
		domains: true;
		buildRegistry: { columns: { password: false } };
	}
>;

/** Images built on a build server, keyed by compose service name. */
export type PrebuiltImages = {
	registry: Registry;
	images: Record<string, string>;
};

type CreateCommandOptions = {
	prebuilt?: boolean;
	projectPath?: string;
	build?: boolean;
};

const getRegistryLoginCommand = (registry: Registry) =>
	`${safeDockerLoginCommand(
		registry.registryUrl,
		registry.username,
		registry.password,
	)} || { echo "❌ Registry login failed"; exit 1; }`;

export const getBuildComposeCommand = async (
	rawCompose: ComposeNested,
	options?: { targetServerId?: string | null; prebuilt?: PrebuiltImages },
) => {
	const compose = await withResolvedVaultRefs(rawCompose);
	const targetServerId =
		options?.targetServerId !== undefined
			? options.targetServerId
			: compose.serverId;
	const { COMPOSE_PATH } = paths(!!targetServerId);
	const { sourceType, appName, mounts, composeType, domains } = compose;
	const projectPath = join(COMPOSE_PATH, compose.appName, "code");
	const prebuilt = options?.prebuilt;
	const prebuiltServices = Object.keys(prebuilt?.images ?? {});
	const projectDirectory = mounts.length > 0 ? projectPath : undefined;
	const command = createCommand(compose, {
		prebuilt: !!prebuilt,
		projectPath: projectDirectory,
	});
	const envCommand = compose.createEnvFile
		? getCreateEnvFileCommand(compose, targetServerId)
		: "";
	const exportEnvCommand = getExportEnvCommand(compose);

	const registryLoginCommand =
		prebuilt && prebuiltServices.length > 0
			? getRegistryLoginCommand(prebuilt.registry)
			: "";

	// Stack deploys resolve images themselves; only compose needs an explicit
	// pull so a re-pushed tag replaces any stale local copy.
	const pullCommand =
		prebuiltServices.length > 0 && composeType === "docker-compose"
			? `env -i PATH="$PATH" HOME="$HOME" docker ${getComposeBaseArgs(compose, projectDirectory)} pull ${quote(prebuiltServices)} 2>&1 || { echo "Error: ❌ Pulling prebuilt images failed"; exit 1; }`
			: "";

	const guardPolicy = await getResourceGuardPolicy(targetServerId);
	const budget = await prepareComposeBudget({
		appName,
		composeType,
		serverId: targetServerId,
		policy: guardPolicy,
		overrides: { cpus: compose.cpuBudget, memoryMb: compose.memoryBudgetMb },
	});
	const newCompose = await writeDomainsToCompose(compose, domains, {
		loadServerId: targetServerId,
		transform: (spec) => {
			const guarded = applyResourceGuardToCompose(
				prebuilt ? applyPrebuiltImages(spec, prebuilt.images) : spec,
				guardPolicy,
				composeType,
			);
			return budget.slice ? applyComposeSlice(guarded, budget.slice) : guarded;
		},
	});

	const logContent = `
App Name: ${appName}
Build Compose 🐳
Detected: ${mounts.length} mounts 📂
Command: docker ${command}
Source Type: docker ${sourceType} ✅
Compose Type: ${composeType} ✅
Remote Build: ${prebuilt ? `enabled (${prebuiltServices.length} prebuilt images)` : "disabled"}
Resource Guard: ${guardPolicy ? `default ${formatGuardMemory(guardPolicy.defaultMemoryLimitBytes)} per service, max ${formatGuardMemory(guardPolicy.allocatableMemoryBytes)}` : "unavailable (server capacity unreadable)"}
Stack Budget: ${budget.log}`;

	const logBox = boxen(logContent, {
		padding: {
			left: 1,
			right: 1,
			bottom: 1,
		},
		width: 80,
		borderStyle: "double",
	});

	const bashCommand = `
	set -e
	{
		echo ${quote([logBox])};

		${newCompose}

		${envCommand}

		cd ${quote([projectPath])};

		${registryLoginCommand}

		${pullCommand}

		${compose.isolatedDeployment ? `docker network inspect ${compose.appName} >/dev/null 2>&1 || docker network create ${compose.composeType === "stack" ? "--driver overlay" : ""} --attachable ${compose.appName}` : ""}
		env -i PATH="$PATH" HOME="$HOME" ${exportEnvCommand} docker ${command.split(" ").join(" ")} 2>&1 || { echo "Error: ❌ Docker command failed"; exit 1; }
		${compose.isolatedDeployment ? `docker network connect ${compose.appName} $(docker ps --filter "name=dokploy-traefik" -q) >/dev/null 2>&1` : ""}
		${compose.isolatedDeployment ? "" : getDokployNetworkConflictCommand(compose.appName)}

		echo "Docker Compose Deployed: ✅";
	} || {
		echo "Error: ❌ Script execution failed";
		exit 1
	}
	`;

	return bashCommand;
};

const sanitizeImageName = (name: string) =>
	name.toLowerCase().replace(/[^a-z0-9._-]/g, "-");

/**
 * Pins buildable services without an explicit `image:` to compose's default
 * name (`<project>-<service>`), so sibling Dockerfiles that `FROM` it keep
 * working and we know exactly which local image to push.
 */
export const applyDefaultBuildImageNames = (
	spec: ComposeSpecification,
	appName: string,
): ComposeSpecification => {
	const result = structuredClone(spec);
	for (const [serviceName, service] of Object.entries(result.services ?? {})) {
		if (service?.build && !service.image) {
			service.image = `${sanitizeImageName(appName)}-${sanitizeImageName(serviceName)}`;
		}
	}
	return result;
};

/**
 * Returns the build-server script that writes the compose file and runs
 * `docker compose build`, or null when no service has a `build:` section.
 */
export const getComposeRemoteBuildCommand = async (
	rawCompose: ComposeNested,
	buildServerId: string,
	registry: Registry,
	options?: { platform?: string },
) => {
	const compose = await withResolvedVaultRefs(rawCompose);
	const { COMPOSE_PATH } = paths(true);
	const { appName, composeType, mounts } = compose;
	const projectPath = join(COMPOSE_PATH, compose.appName, "code");

	const composeSpec = await addDomainToCompose(
		{ ...compose, serverId: buildServerId },
		[],
	);
	if (!composeSpec || !hasBuildableServices(composeSpec)) {
		return null;
	}

	const platform = options?.platform;
	const composeWrite = await writeDomainsToCompose(compose, [], {
		loadServerId: buildServerId,
		transform: (spec) => {
			const named = applyDefaultBuildImageNames(spec, appName);
			return platform ? applyBuildPlatform(named, platform) : named;
		},
	});
	const envCommand = compose.createEnvFile
		? getCreateEnvFileCommand(compose, buildServerId)
		: "";
	const exportEnvCommand = getExportEnvCommand(compose);
	const baseArgs = getComposeBaseArgs(
		compose,
		mounts.length > 0 ? projectPath : undefined,
	);

	const logContent = `
App Name: ${appName}
Remote Build Compose 🐳
Compose Type: ${composeType} ✅
Target Platform: ${platform ?? "native"}`;

	const logBox = boxen(logContent, {
		padding: { left: 1, right: 1, bottom: 1 },
		width: 80,
		borderStyle: "double",
	});

	return `
	set -e
	{
		echo "${logBox}";

		${composeWrite}

		${envCommand}

		cd "${projectPath}";

		${getRegistryLoginCommand(registry)}

		env -i PATH="$PATH" HOME="$HOME" ${exportEnvCommand} docker ${baseArgs} build 2>&1 || { echo "Error: ❌ Docker compose build failed"; exit 1; }

		echo "Remote Compose Build: ✅";
	} || {
		echo "Error: ❌ Remote build script execution failed";
		exit 1
	}
	`;
};

/** Prints the fully interpolated compose model as JSON on the build server. */
export const getComposeConfigCommand = (compose: ComposeNested) => {
	const { COMPOSE_PATH } = paths(true);
	const projectPath = join(COMPOSE_PATH, compose.appName, "code");
	const baseArgs = getComposeBaseArgs(
		compose,
		compose.mounts.length > 0 ? projectPath : undefined,
	);
	return `cd ${quote([projectPath])} && env -i PATH="$PATH" HOME="$HOME" ${getExportEnvCommand(compose)} docker ${baseArgs} config --format json`;
};

type ComposeConfigOutput = {
	services?: Record<string, { image?: string; build?: unknown } | null>;
};

export const resolveBuiltImages = (configJson: string) => {
	const config = JSON.parse(configJson) as ComposeConfigOutput;
	return Object.entries(config.services ?? {}).flatMap(
		([service, definition]) =>
			definition?.build && definition.image
				? [{ service, localImage: definition.image }]
				: [],
	);
};

export const getRemoteImageRef = (
	registry: Registry,
	appName: string,
	service: string,
	tag: string,
) =>
	getRegistryTag(
		registry,
		`${sanitizeImageName(appName)}-${sanitizeImageName(service)}:${tag}`,
	);

/** Docker tags allow [A-Za-z0-9_.-], max 128 chars, not starting with . or - */
export const sanitizeImageTag = (tag: string) =>
	tag
		.replace(/[^A-Za-z0-9_.-]/g, "-")
		.replace(/^[.-]+/, "")
		.slice(0, 128);

export const getPushImagesCommand = (
	registry: Registry,
	images: { localImage: string; remoteImage: string }[],
) => {
	const pushes = images
		.map(
			({ localImage, remoteImage }) => `
		echo ${quote([`📦 Pushing ${localImage} → ${remoteImage}`])};
		docker tag ${quote([localImage])} ${quote([remoteImage])} 2>&1;
		docker push ${quote([remoteImage])} 2>&1 || { echo ${quote([`Error: ❌ Push failed for ${remoteImage}`])}; exit 1; }`,
		)
		.join("\n");
	// Drop only the registry tags; the local images stay as build cache.
	const untag = images
		.map(
			({ remoteImage }) =>
				`docker rmi ${quote([remoteImage])} >/dev/null 2>&1 || true;`,
		)
		.join("\n");

	return `
	set -e
	{
		${getRegistryLoginCommand(registry)}
		${pushes}
		${untag}
		echo "Remote Compose Push: ✅";
	} || {
		echo "Error: ❌ Pushing images failed";
		exit 1
	}
	`;
};

const CONTAINER_FORMAT = `{{.Label "com.docker.compose.project"}}{{.Label "com.docker.stack.namespace"}}|{{.Label "com.docker.compose.service"}}|{{.Label "com.docker.swarm.service.name"}}|{{.Networks}}`;

const SERVICE_FORMAT = `{{index .Spec.Labels "com.docker.stack.namespace"}}||{{.Spec.Name}}|{{range .Spec.TaskTemplate.Networks}}{{.Target}},{{end}}|{{if .Spec.Mode.Replicated}}{{.Spec.Mode.Replicated.Replicas}}{{end}}`;

const CONFLICT_AWK = String.raw`BEGIN { FS = "|" }
$1 != "" {
	s = $2
	if (s == "" && index($3, $1 "_") == 1) s = substr($3, length($1) + 2)
	if (s == "" || $5 == "0") next
	svc[$1, s] = 1
	if ((index("," $4 ",", ",dokploy-network,") || (net != "" && index("," $4 ",", "," net ","))) && !svcOn[$1, s]++) onCount[$1]++
}
END {
	for (key in svc) {
		split(key, pk, SUBSEP); p = pk[1]; s = pk[2]
		if (p == app || !((app, s) in svc) || warned[s]) continue
		if ((svcOn[p, s] && onCount[app] - (svcOn[app, s] > 0) > 0) || (svcOn[app, s] && onCount[p] - (svcOn[p, s] > 0) > 0)) {
			warned[s] = 1
			print "⚠️ Warning: another app on dokploy-network also has a service called \"" s "\", so calls to \"" s "\" can reach the wrong app. Enable Isolated Deployment or rename the service."
		}
	}
}`;

export const getDokployNetworkConflictCommand = (appName: string) =>
	`{ docker ps --format '${CONTAINER_FORMAT}'; docker service inspect --format '${SERVICE_FORMAT}' $(docker service ls -q); } 2>/dev/null | awk -v ${quote([`app=${appName}`])} -v net="$(docker network inspect --format '{{.Id}}' dokploy-network 2>/dev/null)" '${CONFLICT_AWK}' || true;`;

// Shell control characters that must never appear in a user-provided compose
// command: they would let it break out of the `docker ${command}` invocation
// into arbitrary host commands. A normal docker compose CLI line never needs them.
// Removed '&' from the blocklist to allow '&&' chaining
const UNSAFE_COMPOSE_COMMAND = /[;|`$(){}<>\n\\]/;

const sanitizeCommand = (command: string) => {
	const sanitizedCommand = command.trim();

	if (UNSAFE_COMPOSE_COMMAND.test(sanitizedCommand)) {
		throw new Error(
			"Invalid characters in compose command: shell control characters are not allowed",
		);
	}

	if (sanitizedCommand.includes("&")) {
		// Block single '&' (e.g., backgrounding tasks) or malformed chains like '&&&'
		if (
			/(?<!&)&(?!&)/.test(sanitizedCommand) ||
			sanitizedCommand.includes("&&&")
		) {
			throw new Error("Single '&' is not allowed. Use '&&' for chaining.");
		}

		// Split by '&&' and check that every chained command (skipping the first one) is safe
		const chains = sanitizedCommand.split("&&").map((cmd) => cmd.trim());
		const isSafeChain = chains
			.slice(1)
			.every(
				(cmd) =>
					cmd.startsWith("docker compose ") ||
					cmd.startsWith("docker-compose "),
			);

		if (!isSafeChain) {
			throw new Error(
				"Chained commands must strictly start with 'docker compose '",
			);
		}
	}

	const parts = sanitizedCommand.split(/\s+/);
	const restCommand = parts.map((arg) => arg.replace(/^"(.*)"$/, "$1"));

	return restCommand.join(" ");
};

/** `compose -p <app> [--project-directory] [--env-file] -f <file>` */
export const getComposeBaseArgs = (
	compose: ComposeNested,
	projectPath?: string,
) => {
	const { appName, sourceType } = compose;
	const path =
		sourceType === "raw" ? "docker-compose.yml" : compose.composePath;
	const projectDirectoryFlag = projectPath
		? `--project-directory ${quote([projectPath])} `
		: "";
	const envFileFlag = compose.createEnvFile
		? `--env-file ${quote([join(dirname(compose.composePath || "docker-compose.yml"), ".env")])} `
		: "";
	return `compose -p ${quote([appName])} ${projectDirectoryFlag}${envFileFlag}-f ${quote([path])}`;
};

export const createCommand = (
	compose: ComposeNested,
	options?: CreateCommandOptions | string,
) => {
	const {
		prebuilt,
		projectPath,
		build = true,
	} = typeof options === "string" ? { projectPath: options } : (options ?? {});
	const { composeType, appName, sourceType } = compose;
	if (compose.command?.trim()) {
		return `${sanitizeCommand(compose.command)}`;
	}

	const path =
		sourceType === "raw" ? "docker-compose.yml" : compose.composePath;
	let command = "";

	if (composeType === "docker-compose") {
		const pullFlag = compose.pullImages ? " --pull always" : "";
		const buildFlags = build
			? ` ${prebuilt ? "--no-build" : "--build"} --remove-orphans${pullFlag}`
			: "";
		command = `${getComposeBaseArgs(compose, projectPath)} up -d${buildFlags}`;
	} else if (composeType === "stack") {
		command = `stack deploy -c ${quote([path])} ${quote([appName])} --prune --with-registry-auth`;
	}

	return command;
};

export type DeployedComposeConfig = {
	configFiles: string[];
	workingDir: string;
	envFiles: string[];
};

export const getDeployedComposeConfigCommand = (appName: string) =>
	`docker ps -a --filter ${quote([`label=com.docker.compose.project=${appName}`])} --format ${quote(['{{.Label "com.docker.compose.project.config_files"}}\t{{.Label "com.docker.compose.project.working_dir"}}\t{{.Label "com.docker.compose.project.environment_file"}}'])}`;

// `docker ps` lists the newest container first, which carries the files of the latest deploy.
export const parseDeployedComposeConfig = (
	stdout: string,
): DeployedComposeConfig | null => {
	const line = stdout.split("\n").find((l) => l !== "");
	if (line === undefined) return null;
	const [configFiles = "", workingDir = "", envFiles = ""] = line.split("\t");
	const list = (value: string) =>
		value
			.split(",")
			.map((v) => v.trim())
			.filter(Boolean);
	return {
		configFiles: list(configFiles),
		workingDir: workingDir.trim(),
		envFiles: list(envFiles),
	};
};

export const getStartComposeCommand = (
	compose: ComposeNested,
	deployed: DeployedComposeConfig | null,
) => {
	const { COMPOSE_PATH } = paths(!!compose.serverId);
	const projectPath = join(COMPOSE_PATH, compose.appName, "code");
	const appName = quote([compose.appName]);

	const startCommand = `env -i PATH="$PATH" docker compose -p ${appName} start`;

	let command: string;
	if (!deployed) {
		command = `env -i PATH="$PATH" HOME="$HOME" docker ${createCommand(
			compose,
			{
				projectPath: compose.mounts.length > 0 ? projectPath : undefined,
				build: false,
			},
		)}`;
	} else if (deployed.configFiles.length > 0 && deployed.workingDir) {
		const files = deployed.configFiles.map((f) => `-f ${quote([f])}`);
		const envFiles = deployed.envFiles.map((f) => `--env-file ${quote([f])}`);
		// Fetching services rewrites the code directory (and drops the generated .env),
		// so only read the deployed files if they are all still there.
		const filesExist = [
			`[ -d ${quote([deployed.workingDir])} ]`,
			...[...deployed.configFiles, ...deployed.envFiles].map(
				(f) => `[ -f ${quote([f])} ]`,
			),
		].join(" && ");
		command = `if ${filesExist}; then
	env -i PATH="$PATH" HOME="$HOME" docker compose -p ${appName} --project-directory ${quote([deployed.workingDir])} ${[...files, ...envFiles].join(" ")} up -d --no-recreate
else
	${startCommand}
fi`;
	} else {
		command = startCommand;
	}

	return `set -e
cd ${quote([projectPath])}
${compose.isolatedDeployment ? `docker network inspect ${appName} >/dev/null 2>&1 || docker network create --attachable ${appName} >/dev/null` : ""}
${command}
${compose.isolatedDeployment ? `docker network connect ${appName} $(docker ps --filter "name=dokploy-traefik" -q) >/dev/null 2>&1 || true` : ""}`;
};

export const getCreateEnvFileCommand = (
	compose: ComposeNested,
	targetServerId?: string | null,
) => {
	const { COMPOSE_PATH } = paths(!!(targetServerId ?? compose.serverId));
	const { env, composePath, appName } = compose;
	const composeFilePath =
		join(COMPOSE_PATH, appName, "code", composePath) ||
		join(COMPOSE_PATH, appName, "code", "docker-compose.yml");

	const envFilePath = join(dirname(composeFilePath), ".env");

	let envContent = `APP_NAME=${appName}\n`;
	envContent += `COMPOSE_PROJECT_NAME=${appName}\n`;
	envContent += env || "";
	if (!envContent.includes("DOCKER_CONFIG")) {
		envContent += "\nDOCKER_CONFIG=/root/.docker";
	}

	if (compose.randomize) {
		envContent += `\nCOMPOSE_PREFIX=${compose.suffix}`;
	}

	const envFileContent = (
		compose.composeType === "stack"
			? prepareEnvironmentVariables(
					envContent,
					compose.environment.project.env,
					compose.environment.env,
				)
			: prepareEnvironmentVariablesForFile(
					envContent,
					compose.environment.project.env,
					compose.environment.env,
				)
	).join("\n");

	const encodedContent = encodeBase64(envFileContent);
	return `
touch ${quote([envFilePath])};
echo "${encodedContent}" | base64 -d > ${quote([envFilePath])};
	`;
};

const getExportEnvCommand = (compose: ComposeNested) => {
	if (compose.composeType !== "stack") return "";

	const envVars = getEnvironmentVariablesObject(
		compose.env,
		compose.environment.project.env,
		compose.environment.env,
	);
	const exports = Object.entries(envVars)
		.map(([key, value]) => `${key}=${quote([value])}`)
		.join(" ");

	return exports ? `${exports}` : "";
};
