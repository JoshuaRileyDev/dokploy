import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
	/** How the fake setup script's SSH stream ends. */
	ending: {
		exitCode: 0 as number | null,
		signal: undefined as string | undefined,
	},
	validation: vi.fn(),
	updateDeploymentStatus: vi.fn(async () => {}),
	logPath: "",
}));

vi.mock("@dokploy/server/services/server", () => ({
	findServerById: vi.fn(async () => ({
		serverId: "srv",
		name: "vmi3795100",
		sshKeyId: "key",
		sshKey: { privateKey: "private" },
		ipAddress: "203.0.113.10",
		port: 22,
		username: "root",
		command: "",
		serverRoles: ["deploy"],
		metricsConfig: { server: {}, containers: {} },
	})),
	updateServerById: vi.fn(),
}));
vi.mock("@dokploy/server/services/deployment", () => ({
	createServerDeployment: vi.fn(async () => ({
		deploymentId: "dep",
		logPath: mocks.logPath,
	})),
	updateDeploymentStatus: mocks.updateDeploymentStatus,
}));
vi.mock("@dokploy/server/utils/filesystem/directory", () => ({
	recreateDirectory: vi.fn(async () => {}),
}));
vi.mock("@dokploy/server/setup/server-validate", async (importActual) => ({
	...(await importActual<object>()),
	serverValidate: mocks.validation,
}));
vi.mock("ssh2", async () => {
	const { EventEmitter } = await import("node:events");
	return {
		Client: class extends EventEmitter {
			end() {}
			connect() {
				queueMicrotask(() => this.emit("ready"));
				return this;
			}
			exec(_command: string, callback: (error: null, stream: unknown) => void) {
				const stream = Object.assign(new EventEmitter(), {
					stderr: new EventEmitter(),
				});
				callback(null, stream);
				queueMicrotask(() => {
					stream.emit("data", "1. Installing required packages\n");
					if (mocks.ending.exitCode !== null || mocks.ending.signal) {
						stream.emit("exit", mocks.ending.exitCode, mocks.ending.signal);
					}
					stream.emit("close");
				});
			}
		},
	};
});

const { serverSetup } = await import("@dokploy/server/setup/server-setup");

const installed = {
	docker: { version: "28.5.0", enabled: true },
	rclone: { version: "1", enabled: true },
	nixpacks: { version: "1", enabled: true },
	buildpacks: { version: "1", enabled: true },
	railpack: { version: "1", enabled: true },
	act: { version: "0.0.0", enabled: false },
	traefik: { version: "3", enabled: true },
	isDokployNetworkInstalled: true,
	isSwarmInstalled: true,
	isSwarmWorker: false,
	isMainDirectoryInstalled: true,
	privilegeMode: "root",
	dockerGroupMember: false,
};

beforeEach(() => {
	mocks.logPath = path.join(
		mkdtempSync(path.join(tmpdir(), "dokploy-setup-")),
		"setup.log",
	);
	mocks.ending = { exitCode: 0, signal: undefined };
	mocks.validation.mockReset().mockResolvedValue(installed);
	mocks.updateDeploymentStatus.mockClear();
});

const run = async () => {
	const logs: string[] = [];
	const result = await serverSetup("srv", (data) => logs.push(String(data)));
	return { result, log: logs.join("") };
};

describe("serverSetup outcome", () => {
	it("is done only after validation confirms the install", async () => {
		const { result, log } = await run();

		expect(result).toEqual({ ok: true });
		expect(mocks.updateDeploymentStatus).toHaveBeenCalledWith("dep", "done");
		expect(log).toContain("1. Installing required packages");
		expect(log).toContain("Installation checked: ✅");
	});

	it("fails when the script exits non-zero, e.g. apt couldn't get the dpkg lock", async () => {
		mocks.ending = { exitCode: 100, signal: undefined };

		const { result, log } = await run();

		expect(result).toEqual({
			ok: false,
			error: "The setup script failed with exit code 100",
		});
		expect(mocks.updateDeploymentStatus).toHaveBeenCalledWith("dep", "error");
		expect(mocks.validation).not.toHaveBeenCalled();
		expect(log).toContain("❌");
	});

	it("fails when the SSH session drops before the script reports an exit status", async () => {
		mocks.ending = { exitCode: null, signal: undefined };

		const { result } = await run();

		expect(result).toMatchObject({
			ok: false,
			error: expect.stringMatching(/closed before the setup script finished/),
		});
		expect(mocks.updateDeploymentStatus).not.toHaveBeenCalledWith(
			"dep",
			"done",
		);
	});

	it("fails when the script exits 0 but Docker, Swarm, Traefik or the network are missing", async () => {
		mocks.validation.mockResolvedValue({
			...installed,
			docker: { version: "0.0.0", enabled: false },
			traefik: { version: "0.0.0", enabled: false },
			isSwarmInstalled: false,
			isDokployNetworkInstalled: false,
		});

		const { result } = await run();

		expect(result).toEqual({
			ok: false,
			error:
				"Setup finished but Docker, Docker Swarm, Traefik, the dokploy-network network are missing on the server",
		});
		expect(mocks.updateDeploymentStatus).toHaveBeenCalledWith("dep", "error");
	});
});
