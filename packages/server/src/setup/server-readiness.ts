import { createHash } from "node:crypto";
import { Socket } from "node:net";
import { Client } from "ssh2";

/**
 * Shell function that succeeds while apt or dpkg is busy. dpkg takes fcntl
 * locks, which `flock` can't see and `fuser` isn't always installed to find,
 * so the lock files' inodes are looked up in /proc/locks instead.
 */
export const aptBusyFunction = `
apt_busy() {
	for lock_file in /var/lib/dpkg/lock-frontend /var/lib/dpkg/lock /var/lib/apt/lists/lock /var/cache/apt/archives/lock; do
		[ -e "$lock_file" ] || continue
		lock_inode=$(stat -c %i "$lock_file" 2>/dev/null) || continue
		if awk -v ino="$lock_inode" '{ for (i = 1; i <= NF; i++) if ($i ~ (":" ino "$")) found = 1 } END { exit !found }' /proc/locks 2>/dev/null; then
			return 0
		fi
	done
	pgrep -x 'apt|apt-get|dpkg' >/dev/null 2>&1
}
`;

/**
 * Waits for first-boot cloud-init and any running apt/dpkg before setup
 * touches packages. Setup used to start apt while Contabo's first-boot
 * dist-upgrade held the lock, exit early and still report "done".
 */
export const waitForPackageManagerScript = (timeoutSeconds = 900) => `
${aptBusyFunction}
if command -v cloud-init >/dev/null 2>&1 && cloud-init status 2>/dev/null | grep -q 'running'; then
	echo "Waiting for cloud-init to finish first-boot setup"
	timeout ${timeoutSeconds} cloud-init status --wait >/dev/null 2>&1 || true
fi
apt_waited=0
while apt_busy; do
	if [ "$apt_waited" -ge ${timeoutSeconds} ]; then
		echo "Another apt/dpkg process has held the package lock for over ${Math.round(timeoutSeconds / 60)} minutes. Wait for it to finish (or reboot the server) and run Setup Server again. ❌"
		exit 1
	fi
	if [ $((apt_waited % 30)) -eq 0 ]; then
		echo "Waiting for another apt/dpkg process to finish (\${apt_waited}s)"
	fi
	sleep 5
	apt_waited=$((apt_waited + 5))
done
`;

/** Prints one `key: value` line per readiness fact; see `parseReadinessState`. */
export const readinessStateCommand = `
${aptBusyFunction}
if command -v cloud-init >/dev/null 2>&1; then
	echo "cloud-init: $(cloud-init status 2>/dev/null | sed -n 's/^status: *//p' | head -n 1)"
else
	echo "cloud-init: absent"
fi
if apt_busy; then echo "apt: busy"; else echo "apt: idle"; fi
if [ -f /var/run/reboot-required ]; then echo "reboot: required"; else echo "reboot: no"; fi
echo "boot: $(cat /proc/sys/kernel/random/boot_id 2>/dev/null)"
`;

// Non-root logins (e.g. "ubuntu") need sudo, and sudo -n fails instead of
// prompting; the boot id check then reports that the reboot never happened.
export const rebootCommand = `nohup sh -c 'sleep 1; if [ "$(id -u)" -eq 0 ]; then systemctl reboot || reboot; else sudo -n systemctl reboot; fi' >/dev/null 2>&1 &`;

export type CloudInitState = "absent" | "pending" | "running" | "done";

export interface ReadinessState {
	cloudInit: CloudInitState;
	/** Set when cloud-init finished with an error; Contabo's own bootcmd always exits 1. */
	cloudInitError: boolean;
	aptBusy: boolean;
	rebootRequired: boolean;
	bootId: string;
}

export const parseReadinessState = (output: string): ReadinessState => {
	const values = new Map<string, string>();
	for (const line of output.split("\n")) {
		const match = line.match(/^([a-z-]+):\s*(.*)$/);
		if (match) values.set(match[1] as string, (match[2] as string).trim());
	}
	const status = (values.get("cloud-init") ?? "").toLowerCase();
	// Newer cloud-init prints "degraded done"/"degraded running"; "disabled"
	// means it will never run on this boot.
	const cloudInit: CloudInitState =
		status === "absent"
			? "absent"
			: status.includes("running")
				? "running"
				: status.includes("done") ||
						status.includes("error") ||
						status.includes("disabled")
					? "done"
					: "pending";
	return {
		cloudInit,
		cloudInitError: status.includes("error") || status.includes("degraded"),
		aptBusy: values.get("apt") === "busy",
		rebootRequired: values.get("reboot") === "required",
		bootId: values.get("boot") ?? "",
	};
};

export type KeyLoginResult =
	| { ok: true; hostKey: string }
	| { ok: false; authRejected: boolean; hostKey?: string; message: string };

export interface ReadinessProbes {
	/** Resolves true once something on the port answers with an SSH banner. */
	sshBanner(): Promise<boolean>;
	keyLogin(): Promise<KeyLoginResult>;
	/** Runs a command over a key login. */
	run(command: string): Promise<{ code: number; output: string }>;
	sleep(ms: number): Promise<void>;
	now(): number;
}

export interface ReadinessOptions {
	onProgress: (message: string) => void;
	/** Overall budget from the first probe. */
	timeoutMs?: number;
	pollMs?: number;
	/**
	 * How long the key may keep being refused once SSH answers. Cloud-init
	 * writes authorized_keys a little after sshd starts, so a refusal is
	 * normal at first; after this it means the key was never installed.
	 */
	keyGraceMs?: number;
	/**
	 * cloud-init sometimes sits in "not started" on images that never run it.
	 * After this long it is treated as finished.
	 */
	cloudInitStartGraceMs?: number;
	/** Reboot when the server asks for one. Off for servers that already run the user's apps. */
	allowReboot: boolean;
	rebootTimeoutMs?: number;
	/**
	 * The host key the server had before a reinstall. Logins are ignored
	 * until the host key changes, so the old system can't be mistaken for
	 * the new one while the reinstall is still starting.
	 */
	previousHostKey?: string;
}

export interface ReadinessReport {
	rebooted: boolean;
	cloudInitError: boolean;
	/** Milliseconds from the start of the wait until each milestone. */
	timings: Partial<
		Record<"banner" | "login" | "cloudInit" | "aptIdle" | "rebooted", number>
	>;
}

export class ServerNotReadyError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "ServerNotReadyError";
	}
}

/**
 * Polls until a server is safe to set up: SSH answers, the key logs in,
 * cloud-init is finished, nothing holds the apt/dpkg lock and, if allowed,
 * a pending reboot has been done.
 */
export const waitForServerReady = async (
	probes: ReadinessProbes,
	options: ReadinessOptions,
): Promise<ReadinessReport> => {
	const {
		onProgress,
		timeoutMs = 20 * 60_000,
		pollMs = 3_000,
		keyGraceMs = 4 * 60_000,
		cloudInitStartGraceMs = 2 * 60_000,
		allowReboot,
		rebootTimeoutMs = 5 * 60_000,
		previousHostKey,
	} = options;
	const startedAt = probes.now();
	const elapsed = () => probes.now() - startedAt;
	const seconds = () => Math.round(elapsed() / 1000);
	const report: ReadinessReport = {
		rebooted: false,
		cloudInitError: false,
		timings: {},
	};
	const checkDeadline = (waitingFor: string) => {
		if (elapsed() >= timeoutMs) {
			throw new ServerNotReadyError(
				`Timed out after ${Math.round(timeoutMs / 60_000)} minutes waiting for ${waitingFor}`,
			);
		}
	};

	const waitForBanner = async () => {
		while (!(await probes.sshBanner())) {
			checkDeadline("SSH to answer");
			onProgress(`Waiting for SSH to answer (${seconds()}s)`);
			await probes.sleep(pollMs);
		}
	};

	const waitForLogin = async () => {
		let refusedSince: number | null = null;
		for (;;) {
			const result = await probes.keyLogin();
			const isOldSystem =
				!!previousHostKey && result.hostKey === previousHostKey;
			if (result.ok && !isOldSystem) return;
			if (isOldSystem) {
				refusedSince = null;
				onProgress(`Waiting for the reinstall to start (${seconds()}s)`);
			} else if (!result.ok && result.authRejected) {
				refusedSince ??= probes.now();
				if (probes.now() - refusedSince >= keyGraceMs) {
					throw new ServerNotReadyError(
						`SSH is up but the server keeps refusing Dokploy's key (${Math.round(keyGraceMs / 60_000)} minutes). The key was not installed in root's authorized_keys.`,
					);
				}
				onProgress(`Waiting for the SSH key to be installed (${seconds()}s)`);
			} else {
				refusedSince = null;
				onProgress(`Waiting for SSH to accept logins (${seconds()}s)`);
			}
			checkDeadline("a login with Dokploy's SSH key");
			await probes.sleep(pollMs);
		}
	};

	const readState = async () => {
		const result = await probes.run(readinessStateCommand).catch(() => null);
		return result ? parseReadinessState(result.output) : null;
	};

	const waitForQuiet = async () => {
		let pendingSince: number | null = null;
		for (;;) {
			const state = await readState();
			if (state) {
				if (state.cloudInit === "pending") pendingSince ??= probes.now();
				const cloudInitPending =
					state.cloudInit === "pending" &&
					probes.now() - (pendingSince ?? 0) < cloudInitStartGraceMs;
				if (state.cloudInit !== "running" && !cloudInitPending) {
					report.timings.cloudInit ??= elapsed();
					report.cloudInitError ||= state.cloudInitError;
					if (!state.aptBusy) {
						report.timings.aptIdle = elapsed();
						return state;
					}
					onProgress(
						`Waiting for another apt/dpkg process to finish (${seconds()}s)`,
					);
				} else {
					onProgress(
						`Waiting for cloud-init to finish first-boot setup (${seconds()}s)`,
					);
				}
			} else {
				onProgress(`Reconnecting to check the server (${seconds()}s)`);
			}
			checkDeadline("first-boot setup and apt/dpkg to finish");
			await probes.sleep(pollMs);
		}
	};

	await waitForBanner();
	report.timings.banner = elapsed();
	await waitForLogin();
	report.timings.login = elapsed();
	const state = await waitForQuiet();

	if (state.rebootRequired && allowReboot) {
		onProgress("Rebooting to finish installing updates");
		// The connection can drop before the command reports back.
		await probes.run(rebootCommand).catch(() => {});
		const rebootStartedAt = probes.now();
		for (;;) {
			await probes.sleep(pollMs);
			checkDeadline("the server to come back after rebooting");
			if (probes.now() - rebootStartedAt >= rebootTimeoutMs) {
				throw new ServerNotReadyError(
					`The server didn't come back from a reboot within ${Math.round(rebootTimeoutMs / 60_000)} minutes. Check it in the provider's console.`,
				);
			}
			const after = (await probes.sshBanner()) ? await readState() : null;
			if (after?.bootId && after.bootId !== state.bootId) break;
			onProgress(`Waiting for the server to come back (${seconds()}s)`);
		}
		report.rebooted = true;
		report.timings.rebooted = elapsed();
		await waitForQuiet();
	} else if (state.rebootRequired) {
		onProgress("The server wants a reboot for updates; leaving that to you");
	}

	return report;
};

const fingerprint = (key: Buffer) =>
	`SHA256:${createHash("sha256").update(key).digest("base64").replace(/=+$/, "")}`;

/** Probes that talk to a real server over SSH. */
export const sshReadinessProbes = (connection: {
	host: string;
	port: number;
	username: string;
	privateKey: string;
}): ReadinessProbes => {
	const connect = () =>
		new Promise<{ client: Client; hostKey: string }>((resolve, reject) => {
			const client = new Client();
			let hostKey = "";
			client
				.once("ready", () => resolve({ client, hostKey }))
				.once("error", (error) => {
					client.end();
					reject(Object.assign(error, { hostKey }));
				})
				.connect({
					...connection,
					readyTimeout: 15_000,
					hostVerifier: (key: Buffer) => {
						hostKey = fingerprint(key);
						return true;
					},
				});
		});

	return {
		sshBanner: () =>
			new Promise((resolve) => {
				const socket = new Socket();
				const done = (result: boolean) => {
					socket.destroy();
					resolve(result);
				};
				socket.setTimeout(5_000, () => done(false));
				socket.once("error", () => done(false));
				socket.once("data", (data) =>
					done(data.toString("latin1").startsWith("SSH-")),
				);
				socket.connect(connection.port, connection.host);
			}),
		keyLogin: async () => {
			try {
				const { client, hostKey } = await connect();
				client.end();
				return { ok: true, hostKey };
			} catch (error) {
				const { level, message, hostKey } = error as Error & {
					level?: string;
					hostKey?: string;
				};
				return {
					ok: false,
					authRejected: level === "client-authentication",
					hostKey: hostKey || undefined,
					message,
				};
			}
		},
		run: async (command) => {
			const { client } = await connect();
			try {
				return await new Promise((resolve, reject) => {
					client.exec(command, (error, stream) => {
						if (error) return reject(error);
						let output = "";
						let code: number | null = null;
						stream
							.on("exit", (exitCode: number | null) => {
								code = exitCode;
							})
							.on("data", (data: Buffer) => {
								output += data.toString();
							})
							.on("close", () => resolve({ code: code ?? -1, output }))
							.stderr.on("data", (data: Buffer) => {
								output += data.toString();
							});
					});
				});
			} finally {
				client.end();
			}
		},
		sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
		now: () => Date.now(),
	};
};

/** The server's current host key fingerprint, or undefined if it can't be read. */
export const readHostKey = async (connection: {
	host: string;
	port: number;
	username: string;
	privateKey: string;
}) => {
	const result = await sshReadinessProbes(connection).keyLogin();
	return result.hostKey;
};
