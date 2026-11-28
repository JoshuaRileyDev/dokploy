import { execFileSync, execSync } from "node:child_process";
import { chmodSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
	type KeyLoginResult,
	parseReadinessState,
	type ReadinessProbes,
	readinessStateCommand,
	waitForPackageManagerScript,
	waitForServerReady,
} from "@dokploy/server/setup/server-readiness";
import { describe, expect, it } from "vitest";

type Step<T> = T | (() => T);

/** Probes that replay scripted answers on a fake clock that each sleep advances. */
const fakeServer = (script: {
	banner?: Step<boolean>[];
	login?: Step<KeyLoginResult>[];
	states?: string[];
	/** States served once a reboot was asked for. */
	afterReboot?: string[];
}) => {
	let clock = 0;
	let rebootRequested = false;
	const commands: string[] = [];
	const banner = [...(script.banner ?? [])];
	const login = [...(script.login ?? [])];
	const states = [...(script.states ?? [])];
	const afterReboot = [...(script.afterReboot ?? [])];
	const next = <T>(queue: Step<T>[], fallback: T) => {
		const step = queue.length > 1 ? queue.shift() : queue[0];
		if (step === undefined) return fallback;
		return typeof step === "function" ? (step as () => T)() : step;
	};
	const probes: ReadinessProbes = {
		sshBanner: async () => next(banner, true),
		keyLogin: async () => next(login, { ok: true, hostKey: "new" }),
		run: async (command) => {
			commands.push(command);
			if (command.includes("systemctl reboot")) {
				rebootRequested = true;
				return { code: 0, output: "" };
			}
			const queue = rebootRequested ? afterReboot : states;
			return { code: 0, output: next(queue, state({})) };
		},
		sleep: async (ms) => {
			clock += ms;
		},
		now: () => clock,
	};
	return { probes, commands, clock: () => clock };
};

const state = ({
	cloudInit = "done",
	apt = "idle",
	reboot = "no",
	boot = "boot-1",
}: {
	cloudInit?: string;
	apt?: string;
	reboot?: string;
	boot?: string;
}) =>
	`cloud-init: ${cloudInit}\napt: ${apt}\nreboot: ${reboot}\nboot: ${boot}\n`;

const refused: KeyLoginResult = {
	ok: false,
	authRejected: true,
	hostKey: "new",
	message: "All configured authentication methods failed",
};

describe("parseReadinessState", () => {
	it.each([
		["running", "running", false],
		["done", "done", false],
		// Contabo's own bootcmd exits 1, so a finished first boot reports error.
		["error", "done", true],
		["degraded done", "done", true],
		["degraded running", "running", true],
		["disabled", "done", false],
		["not started", "pending", false],
		["", "pending", false],
		["absent", "absent", false],
	])("reads cloud-init %j as %s", (status, cloudInit, cloudInitError) => {
		expect(parseReadinessState(state({ cloudInit: status }))).toMatchObject({
			cloudInit,
			cloudInitError,
		});
	});

	it("reads the lock, reboot and boot id lines", () => {
		expect(
			parseReadinessState(state({ apt: "busy", reboot: "required" })),
		).toEqual({
			cloudInit: "done",
			cloudInitError: false,
			aptBusy: true,
			rebootRequired: true,
			bootId: "boot-1",
		});
	});
});

describe("waitForServerReady", () => {
	it("waits for the banner, the key, cloud-init and the dpkg lock in that order", async () => {
		const progress: string[] = [];
		const { probes, commands } = fakeServer({
			banner: [false, false, true],
			login: [refused, refused, { ok: true, hostKey: "new" }],
			states: [
				state({ cloudInit: "running", apt: "busy" }),
				state({ cloudInit: "error", apt: "busy" }),
				state({ cloudInit: "error", apt: "idle" }),
			],
		});

		const report = await waitForServerReady(probes, {
			allowReboot: true,
			pollMs: 1_000,
			onProgress: (message) => progress.push(message),
		});

		expect(report).toEqual({
			rebooted: false,
			cloudInitError: true,
			timings: {
				banner: 2_000,
				login: 4_000,
				cloudInit: 5_000,
				aptIdle: 6_000,
			},
		});
		expect(commands).toEqual([
			readinessStateCommand,
			readinessStateCommand,
			readinessStateCommand,
		]);
		expect(progress.map((m) => m.replace(/ \(\d+s\)$/, ""))).toEqual([
			"Waiting for SSH to answer",
			"Waiting for SSH to answer",
			"Waiting for the SSH key to be installed",
			"Waiting for the SSH key to be installed",
			"Waiting for cloud-init to finish first-boot setup",
			"Waiting for another apt/dpkg process to finish",
		]);
	});

	it("reboots before setup when the server asks for it, and waits for the new boot", async () => {
		const { probes, commands } = fakeServer({
			states: [state({ reboot: "required", boot: "boot-1" })],
			afterReboot: [
				state({ reboot: "required", boot: "boot-1" }),
				state({ cloudInit: "running", boot: "boot-2" }),
				state({ cloudInit: "running", boot: "boot-2" }),
				state({ boot: "boot-2" }),
			],
		});

		const report = await waitForServerReady(probes, {
			allowReboot: true,
			pollMs: 1_000,
			onProgress: () => {},
		});

		expect(report.rebooted).toBe(true);
		expect(commands.filter((c) => c.includes("systemctl reboot"))).toHaveLength(
			1,
		);
		expect(report.timings.rebooted).toBeLessThan(report.timings.aptIdle ?? 0);
	});

	it("fails when a requested reboot never happens", async () => {
		const { probes } = fakeServer({
			states: [state({ reboot: "required", boot: "boot-1" })],
			afterReboot: [state({ reboot: "required", boot: "boot-1" })],
		});

		await expect(
			waitForServerReady(probes, {
				allowReboot: true,
				pollMs: 10_000,
				rebootTimeoutMs: 60_000,
				onProgress: () => {},
			}),
		).rejects.toThrow(/didn't come back from a reboot within 1 minutes/);
	});

	it("leaves a pending reboot alone on a server that already runs things", async () => {
		const progress: string[] = [];
		const { probes, commands } = fakeServer({
			states: [state({ reboot: "required" })],
		});

		const report = await waitForServerReady(probes, {
			allowReboot: false,
			onProgress: (message) => progress.push(message),
		});

		expect(report.rebooted).toBe(false);
		expect(commands.some((c) => c.includes("systemctl reboot"))).toBe(false);
		expect(progress.at(-1)).toMatch(/wants a reboot/);
	});

	it("fails loudly when SSH is up but the key is never accepted", async () => {
		const { probes, clock } = fakeServer({ login: [refused] });

		await expect(
			waitForServerReady(probes, {
				allowReboot: true,
				pollMs: 5_000,
				keyGraceMs: 60_000,
				onProgress: () => {},
			}),
		).rejects.toThrow(/refusing Dokploy's key.*not installed/);
		expect(clock()).toBe(60_000);
	});

	it("keeps waiting while the address doesn't answer, without counting it as a refused key", async () => {
		const unreachable: KeyLoginResult = {
			ok: false,
			authRejected: false,
			message: "Timed out while waiting for handshake",
		};
		const { probes } = fakeServer({
			login: [
				unreachable,
				unreachable,
				unreachable,
				{ ok: true, hostKey: "new" },
			],
		});

		await expect(
			waitForServerReady(probes, {
				allowReboot: true,
				pollMs: 30_000,
				keyGraceMs: 60_000,
				onProgress: () => {},
			}),
		).resolves.toMatchObject({ rebooted: false });
	});

	it("ignores the old system until a reinstall changes the host key", async () => {
		const { probes } = fakeServer({
			login: [
				{ ok: true, hostKey: "old" },
				{ ...refused, hostKey: "old" },
				{ ok: false, authRejected: false, message: "ECONNREFUSED" },
				{ ok: true, hostKey: "new" },
			],
		});

		const report = await waitForServerReady(probes, {
			allowReboot: true,
			pollMs: 1_000,
			// Refusals from the old system must not use up the grace period.
			keyGraceMs: 1_000,
			previousHostKey: "old",
			onProgress: () => {},
		});

		expect(report.timings.login).toBe(3_000);
	});

	it("treats cloud-init that never starts as finished after the grace period", async () => {
		const { probes } = fakeServer({
			states: [state({ cloudInit: "not started" })],
		});

		const report = await waitForServerReady(probes, {
			allowReboot: true,
			pollMs: 10_000,
			cloudInitStartGraceMs: 30_000,
			onProgress: () => {},
		});

		expect(report.timings.aptIdle).toBe(30_000);
	});

	it("gives up when first boot never finishes", async () => {
		const { probes } = fakeServer({
			states: [state({ cloudInit: "running" })],
		});

		await expect(
			waitForServerReady(probes, {
				allowReboot: true,
				timeoutMs: 60_000,
				pollMs: 10_000,
				onProgress: () => {},
			}),
		).rejects.toThrow(/Timed out after 1 minutes waiting for first-boot setup/);
	});
});

const resolveBin = (name: string) =>
	execSync(`command -v ${name}`, { encoding: "utf8" }).trim();

/**
 * Runs the setup script's package-manager wait with `pgrep` and `cloud-init`
 * replaced, and `sleep` made instant. The dpkg lock files don't exist here,
 * so only the process check decides whether apt is busy.
 */
const runPackageManagerWait = (busyChecks: number, timeoutSeconds = 60) => {
	const dir = mkdtempSync(path.join(tmpdir(), "dokploy-apt-wait-"));
	const counter = path.join(dir, "count");
	writeFileSync(counter, "0");
	const shims: Record<string, string> = {
		pgrep: `#!/bin/sh\nn=$(cat ${counter}); echo $((n + 1)) > ${counter}\n[ "$n" -lt ${busyChecks} ]\n`,
		"cloud-init": `#!/bin/sh\nif [ "$1 $2" = "status --wait" ]; then echo waited >> ${dir}/cloud-init.log; exit 1; fi\necho "status: running"\n`,
		sleep: "#!/bin/sh\nexit 0\n",
		timeout: '#!/bin/sh\nshift\nexec "$@"\n',
	};
	for (const [name, body] of Object.entries(shims)) {
		writeFileSync(path.join(dir, name), body);
		chmodSync(path.join(dir, name), 0o755);
	}
	for (const tool of ["cat", "grep", "awk", "stat"]) {
		try {
			const target = resolveBin(tool);
			writeFileSync(path.join(dir, tool), `#!/bin/sh\nexec ${target} "$@"\n`);
			chmodSync(path.join(dir, tool), 0o755);
		} catch {}
	}
	try {
		const output = execFileSync(
			resolveBin("bash"),
			[
				"-c",
				`set -e\n${waitForPackageManagerScript(timeoutSeconds)}\necho READY`,
			],
			{ encoding: "utf8", env: { ...process.env, PATH: dir } },
		);
		return { code: 0, output };
	} catch (error) {
		const failed = error as { status: number; stdout: string };
		return { code: failed.status, output: failed.stdout };
	}
};

describe("waitForPackageManagerScript", () => {
	it("waits for cloud-init and for apt/dpkg to go idle before continuing", () => {
		const { code, output } = runPackageManagerWait(3);

		expect(code).toBe(0);
		expect(output).toContain(
			"Waiting for cloud-init to finish first-boot setup",
		);
		expect(output).toContain(
			"Waiting for another apt/dpkg process to finish (0s)",
		);
		expect(output.trim().endsWith("READY")).toBe(true);
	});

	it("continues straight away when nothing holds the lock", () => {
		const { code, output } = runPackageManagerWait(0);

		expect(code).toBe(0);
		expect(output).not.toContain("apt/dpkg");
	});

	it("fails with a clear error instead of starting setup under a held lock", () => {
		const { code, output } = runPackageManagerWait(1_000, 20);

		expect(code).toBe(1);
		expect(output).toContain("held the package lock");
		expect(output).toContain("❌");
		expect(output).not.toContain("READY");
	});
});
