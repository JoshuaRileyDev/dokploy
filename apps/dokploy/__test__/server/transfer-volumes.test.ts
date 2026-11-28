import { parse } from "shell-quote";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
	execAsyncRemote: vi.fn(),
	pipeBetweenServers: vi.fn(),
	findComposeById: vi.fn(),
	updateCompose: vi.fn(),
	stopCompose: vi.fn(),
	startCompose: vi.fn(),
	deployCompose: vi.fn(),
	removeCompose: vi.fn(),
}));

vi.mock("@dokploy/server/db", () => ({
	db: {
		query: { network: { findMany: vi.fn(async () => []) } },
		update: vi.fn(() => ({ set: () => ({ where: async () => undefined }) })),
	},
}));
vi.mock("@dokploy/server/utils/process/execAsync", () => ({
	execAsync: vi.fn(),
	execAsyncRemote: mocks.execAsyncRemote,
}));
vi.mock("@dokploy/server/utils/process/remoteStream", () => ({
	pipeBetweenServers: mocks.pipeBetweenServers,
}));
vi.mock("@dokploy/server/utils/docker/utils", () => ({
	removeService: vi.fn(),
}));
vi.mock("@dokploy/server/utils/filesystem/directory", () => ({
	removeDirectoryCode: vi.fn(),
	removeMonitoringDirectory: vi.fn(),
}));
vi.mock("@dokploy/server/utils/traefik/application", () => ({
	readConfig: vi.fn(),
	readRemoteConfig: vi.fn(async () => null),
	removeTraefikConfig: vi.fn(),
	writeConfig: vi.fn(),
	writeConfigRemote: vi.fn(),
}));
vi.mock("@dokploy/server/utils/traefik/domain", () => ({
	manageDomain: vi.fn(),
}));
vi.mock("@dokploy/server/utils/traefik/forward-auth", () => ({
	removeForwardAuthMiddleware: vi.fn(),
}));
vi.mock("@dokploy/server/utils/traefik/middleware", () => ({
	deleteAllMiddlewares: vi.fn(),
	removePathMiddlewares: vi.fn(),
}));
vi.mock("@dokploy/server/utils/traefik/redirect", () => ({
	createRedirectMiddleware: vi.fn(),
}));
vi.mock("@dokploy/server/utils/traefik/security", () => ({
	createSecurityMiddleware: vi.fn(),
}));
vi.mock("@dokploy/server/services/application", () => ({
	findApplicationById: vi.fn(),
	updateApplication: vi.fn(),
	deployApplication: vi.fn(),
}));
vi.mock("@dokploy/server/services/compose", () => ({
	deployCompose: mocks.deployCompose,
	findComposeById: mocks.findComposeById,
	removeCompose: mocks.removeCompose,
	startCompose: mocks.startCompose,
	stopCompose: mocks.stopCompose,
	updateCompose: mocks.updateCompose,
}));
vi.mock("@dokploy/server/services/postgres", () => ({}));
vi.mock("@dokploy/server/services/boat-builds", () => ({
	resolveBoatBuildTarget: vi.fn(async () => null),
	runOnBoatBuildMachine: vi.fn(),
}));
vi.mock("@dokploy/server/services/libsql", () => ({}));
vi.mock("@dokploy/server/services/mariadb", () => ({}));
vi.mock("@dokploy/server/services/mongo", () => ({}));
vi.mock("@dokploy/server/services/mysql", () => ({}));
vi.mock("@dokploy/server/services/redis", () => ({}));
vi.mock("@dokploy/server/services/mount", () => ({
	createFileMount: vi.fn(),
}));
vi.mock("@dokploy/server/services/server", () => ({
	findServerById: async (serverId: string) => ({
		serverId,
		name: serverId,
		organizationId: "org",
		serverStatus: "active",
		serverRoles: ["deploy"],
	}),
}));

import {
	prepareTransfer,
	stageTransfer,
	transferService,
	volumeImportCommand,
} from "@dokploy/server/services/transfer";

const APP = "tmcrm-bmr-zse4nv";
const ANONYMOUS = "a".repeat(64);

interface FakeVolume {
	labels: Record<string, string> | null;
	hasData: boolean;
}

/** Just enough of `docker` on each server to answer the commands a transfer runs. */
const docker = (servers: Record<string, Record<string, FakeVolume>>) => {
	const mounted: Record<string, string[]> = {};
	const out = (stdout: string) => ({ stdout, stderr: "" });
	const volumeName = (command: string) => {
		const tokens = parse(command).filter((t) => typeof t === "string");
		return tokens[tokens.length - 1] as string;
	};

	mocks.execAsyncRemote.mockImplementation(
		async (server: string, command: string) => {
			servers[server] ??= {};
			const volumes = servers[server];
			if (command.startsWith("docker volume ls")) {
				return out(
					Object.entries(volumes)
						.map(
							([name, v]) =>
								`${name}|${v.labels?.["com.docker.compose.project"] ?? ""}|${v.labels?.["com.docker.stack.namespace"] ?? ""}`,
						)
						.join("\n"),
				);
			}
			if (command.startsWith("ids=$(docker ps")) {
				return out((mounted[server] ?? []).map((n) => `${n}\n`).join(""));
			}
			if (command.startsWith("if docker volume inspect")) {
				const name = command.split(" ")[4] as string;
				const volume = volumes[name];
				return out(
					!volume ? "missing" : volume.hasData ? "non-empty" : "empty",
				);
			}
			if (command.startsWith("docker volume inspect --format")) {
				const volume = volumes[volumeName(command)];
				if (!volume) throw new Error("no such volume");
				return out(
					JSON.stringify({
						Driver: "local",
						Labels: volume.labels,
						Options: null,
					}),
				);
			}
			if (command.startsWith("docker volume rm")) {
				for (const token of parse(command.replace(" >/dev/null", ""))) {
					if (typeof token === "string") delete volumes[token];
				}
				return out("");
			}
			if (command.startsWith("docker ps -a --filter")) {
				return out(
					(mounted[server] ?? []).length > 0 || server in servers
						? "c1|db|running|Up 1 minute"
						: "",
				);
			}
			return out("");
		},
	);

	mocks.pipeBetweenServers.mockImplementation(
		async ({ target }: { target: { serverId: string; command: string } }) => {
			const create = target.command.split(" >/dev/null")[0] as string;
			const tokens = parse(create).filter(
				(t): t is string => typeof t === "string",
			);
			const name = tokens[tokens.length - 1] as string;
			const labels: Record<string, string> = {};
			tokens.forEach((token, i) => {
				if (token === "--label") {
					const [k = "", ...v] = (tokens[i + 1] as string).split("=");
					labels[k] = v.join("=");
				}
			});
			servers[target.serverId] ??= {};
			(servers[target.serverId] as Record<string, FakeVolume>)[name] = {
				labels: Object.keys(labels).length > 0 ? labels : null,
				hasData: true,
			};
			return 1024;
		},
	);

	return { servers, mounted };
};

let composeServerId = "old";
let composeType: "docker-compose" | "stack" = "docker-compose";

const compose = () => ({
	composeId: "cmp",
	appName: APP,
	name: "bmr",
	composeType,
	serverId: composeServerId,
	server: { name: composeServerId },
	composeStatus: "done",
	mounts: [],
	environment: { project: { organizationId: "org" } },
});

const input = (targetServerId: string) => ({
	serviceType: "compose" as const,
	serviceId: "cmp",
	targetServerId,
	organizationId: "org",
});

beforeEach(() => {
	vi.clearAllMocks();
	vi.useRealTimers();
	composeServerId = "old";
	composeType = "docker-compose";
	mocks.findComposeById.mockImplementation(async () => compose());
	mocks.updateCompose.mockImplementation(
		async (_id, data: { serverId?: string | null }) => {
			if (data.serverId !== undefined)
				composeServerId = data.serverId as string;
		},
	);
	mocks.deployCompose.mockResolvedValue(true);
});
afterEach(() => vi.useRealTimers());

describe("volumeImportCommand", () => {
	it("recreates the volume with its labels, driver and options", () => {
		expect(
			volumeImportCommand("tmcrm_data", {
				driver: "local",
				labels: { "com.docker.compose.project": "tmcrm", note: "a b" },
				options: {},
			}),
		).toBe(
			"docker volume create --label com.docker.compose.project\\=tmcrm --label 'note=a b' tmcrm_data >/dev/null && docker run --rm -i -v tmcrm_data:/data alpine tar -xzf - --numeric-owner -C /data",
		);
		expect(
			volumeImportCommand("nfs", {
				driver: "rexray",
				options: { type: "nfs" },
			}),
		).toContain("docker volume create --driver rexray --opt type\\=nfs nfs");
	});

	it("stays a bare create when there is nothing to keep", () => {
		expect(volumeImportCommand("v")).toMatch(/^docker volume create v >/);
	});
});

describe("listVolumes", () => {
	it("finds volumes labelled for the compose project", async () => {
		docker({
			old: {
				[`${APP}_postgres_data`]: {
					labels: { "com.docker.compose.project": APP },
					hasData: true,
				},
				other_data: {
					labels: { "com.docker.compose.project": "other" },
					hasData: true,
				},
			},
		});
		const staged = await prepareTransfer(input("new"));
		expect(staged.volumes).toEqual([`${APP}_postgres_data`]);
		expect(staged.stateful).toBe(true);
	});

	it("finds unlabelled volumes by the project's name prefix", async () => {
		docker({
			old: {
				[`${APP}_postgres_data`]: { labels: null, hasData: true },
				[`${APP}_claimed`]: {
					labels: { "com.docker.compose.project": "someone-else" },
					hasData: true,
				},
				"tmcrm-bmr-other_data": { labels: null, hasData: true },
			},
		});
		const staged = await prepareTransfer(input("new"));
		expect(staged.volumes).toEqual([`${APP}_postgres_data`]);
		expect(staged.stateful).toBe(true);
	});

	it("finds unlabelled volumes the containers mount, without anonymous ones", async () => {
		const fake = docker({
			old: { shared_pg: { labels: null, hasData: true } },
		});
		fake.mounted.old = ["shared_pg", ANONYMOUS, "shared_pg"];
		const staged = await prepareTransfer(input("new"));
		expect(staged.volumes).toEqual(["shared_pg"]);
		expect(mocks.execAsyncRemote).toHaveBeenCalledWith(
			"old",
			expect.stringContaining(
				`docker ps -aq --filter label\\=com.docker.compose.project\\=${APP}`,
			),
		);
	});

	it("de-duplicates a volume found by label, prefix and mount", async () => {
		const fake = docker({
			old: {
				[`${APP}_postgres_data`]: {
					labels: { "com.docker.compose.project": APP },
					hasData: true,
				},
			},
		});
		fake.mounted.old = [`${APP}_postgres_data`];
		const staged = await prepareTransfer(input("new"));
		expect(staged.volumes).toEqual([`${APP}_postgres_data`]);
	});

	it("finds stack volumes by namespace label and stack containers", async () => {
		composeType = "stack";
		const fake = docker({
			old: {
				[`${APP}_data`]: {
					labels: { "com.docker.stack.namespace": APP },
					hasData: true,
				},
			},
		});
		fake.mounted.old = ["external_uploads"];
		const staged = await prepareTransfer(input("new"));
		expect(staged.volumes).toEqual([`${APP}_data`, "external_uploads"]);
		expect(mocks.execAsyncRemote).toHaveBeenCalledWith(
			"old",
			expect.stringContaining(
				`--filter label\\=com.docker.stack.namespace\\=${APP}`,
			),
		);
	});

	it("aborts the transfer when the containers can't be inspected", async () => {
		docker({ old: {} });
		const base = mocks.execAsyncRemote.getMockImplementation();
		mocks.execAsyncRemote.mockImplementation(async (server, command) => {
			if (String(command).startsWith("ids=$(docker ps")) {
				throw new Error("Remote command failed with exit code 1");
			}
			return base?.(server, command);
		});
		await expect(prepareTransfer(input("new"))).rejects.toThrow("exit code 1");
	});
});

describe("stageTransfer safety checks", () => {
	it("aborts before stopping the source when a mounted volume is not in the copy list", async () => {
		const fake = docker({ old: {} });
		const staged = await prepareTransfer(input("new"));
		expect(staged.stateful).toBe(false);
		fake.servers.old = { pg_external: { labels: null, hasData: true } };
		fake.mounted.old = ["pg_external"];
		const log = vi.fn();

		await expect(stageTransfer(staged, log)).rejects.toThrow(
			"mounts volume(s) that would not be copied: pg_external",
		);
		expect(mocks.stopCompose).not.toHaveBeenCalled();
		expect(mocks.pipeBetweenServers).not.toHaveBeenCalled();
		expect(mocks.updateCompose).not.toHaveBeenCalledWith(
			"cmp",
			expect.objectContaining({ serverId: "new" }),
		);
		expect(log).not.toHaveBeenCalledWith(
			expect.stringContaining("No persistent data"),
		);
		expect(staged.sourceStopped).toBe(false);
	});

	it("refuses to extract over a target volume that already holds data", async () => {
		docker({
			old: { [`${APP}_postgres_data`]: { labels: null, hasData: true } },
			new: { [`${APP}_postgres_data`]: { labels: null, hasData: true } },
		});
		const staged = await prepareTransfer(input("new"));

		await expect(stageTransfer(staged, vi.fn())).rejects.toThrow(
			`Volume(s) ${APP}_postgres_data already exist on new and hold data`,
		);
		expect(mocks.stopCompose).not.toHaveBeenCalled();
		expect(mocks.pipeBetweenServers).not.toHaveBeenCalled();
	});

	it("recreates an empty target volume so it gets the source's labels", async () => {
		const fake = docker({
			old: {
				[`${APP}_postgres_data`]: {
					labels: { "com.docker.compose.project": APP, custom: "1" },
					hasData: true,
				},
			},
			new: { [`${APP}_postgres_data`]: { labels: null, hasData: false } },
		});
		await stageTransfer(await prepareTransfer(input("new")), vi.fn());

		expect(fake.servers.new?.[`${APP}_postgres_data`]?.labels).toEqual({
			"com.docker.compose.project": APP,
			custom: "1",
		});
	});

	it("removes the volume copies from the target when the transfer rolls back", async () => {
		const fake = docker({
			old: { [`${APP}_postgres_data`]: { labels: null, hasData: true } },
		});
		mocks.deployCompose.mockRejectedValue(new Error("build failed"));

		await expect(
			transferService({ ...input("new"), removeSourceData: false }, vi.fn()),
		).rejects.toThrow("build failed");

		expect(fake.servers.new).toEqual({});
		expect(fake.servers.old?.[`${APP}_postgres_data`]).toBeDefined();
		expect(mocks.startCompose).toHaveBeenCalled();
		expect(composeServerId).toBe("old");
	});
});

describe("transferring a compose service twice", () => {
	const transfer = async (to: string) => {
		vi.useFakeTimers();
		const log = vi.fn();
		const run = transferService({ ...input(to), removeSourceData: false }, log);
		await vi.advanceTimersByTimeAsync(30_000);
		await run;
		vi.useRealTimers();
		return log;
	};

	it("still finds a volume that an earlier transfer imported without labels", async () => {
		// The state on Contabo Server 01 after the 2026-11-27 transfer: a bare, unlabelled volume.
		const fake = docker({
			old: { [`${APP}_postgres_data`]: { labels: null, hasData: true } },
		});

		const first = await transfer("new");
		expect(first).toHaveBeenCalledWith(`Copying volume ${APP}_postgres_data`);
		expect(first).not.toHaveBeenCalledWith(
			expect.stringContaining("No persistent data"),
		);
		expect(fake.servers.new?.[`${APP}_postgres_data`]?.labels).toEqual({
			"com.docker.compose.project": APP,
			"com.docker.compose.volume": "postgres_data",
		});

		// The source copy was kept, so moving back must not hit it with a fresh initdb.
		delete fake.servers.old?.[`${APP}_postgres_data`];
		const second = await transfer("old");
		expect(second).toHaveBeenCalledWith(`Copying volume ${APP}_postgres_data`);
		expect(mocks.pipeBetweenServers).toHaveBeenCalledTimes(2);
		expect(composeServerId).toBe("old");
	});
});
