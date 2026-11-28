import {
	missingSetupComponents,
	type ServerValidation,
} from "@dokploy/server/setup/server-validate";
import { dokployCloudConfig } from "@dokploy/server/utils/cloud-providers";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";

const tool = (enabled: boolean) => ({
	version: enabled ? "1.0.0" : "0.0.0",
	enabled,
});

const validation = (
	overrides: Partial<ServerValidation> = {},
): ServerValidation => ({
	docker: tool(true),
	rclone: tool(true),
	nixpacks: tool(true),
	buildpacks: tool(true),
	railpack: tool(true),
	act: tool(false),
	traefik: tool(true),
	isDokployNetworkInstalled: true,
	isSwarmInstalled: true,
	isSwarmWorker: false,
	isMainDirectoryInstalled: true,
	privilegeMode: "root",
	dockerGroupMember: false,
	...overrides,
});

describe("missingSetupComponents", () => {
	it("passes a fully set up deploy server", () => {
		expect(missingSetupComponents(validation(), ["deploy"])).toEqual([]);
	});

	it("reports what the 11-second 'done' setup on vmi3795100 left out", () => {
		const untouched = validation({
			docker: tool(false),
			traefik: tool(false),
			isDokployNetworkInstalled: false,
			isSwarmInstalled: false,
			isMainDirectoryInstalled: false,
		});

		expect(missingSetupComponents(untouched, ["deploy"])).toEqual([
			"Docker",
			"Docker Swarm",
			"Traefik",
			"the dokploy-network network",
			"/etc/dokploy",
		]);
	});

	it("only needs Docker on a build server", () => {
		const build = validation({
			traefik: tool(false),
			isSwarmInstalled: false,
			isDokployNetworkInstalled: false,
		});

		expect(missingSetupComponents(build, ["build"])).toEqual([]);
		expect(
			missingSetupComponents({ ...build, docker: tool(false) }, ["build"]),
		).toEqual(["Docker"]);
	});

	it("doesn't expect the overlay network to be listed on a Swarm worker", () => {
		const worker = validation({
			isSwarmWorker: true,
			isDokployNetworkInstalled: false,
		});

		expect(missingSetupComponents(worker, ["deploy"])).toEqual([]);
	});

	it("needs act on a workflow server", () => {
		expect(missingSetupComponents(validation(), ["build", "workflow"])).toEqual(
			["the workflow runner (act)"],
		);
	});
});

describe("dokployCloudConfig", () => {
	const publicKey =
		"ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIGq0u2Rj5xYlKxF3m0mF5nYzS0aZkQ2sQm3P3xYjv1Ab dokploy";

	it("adds the key for root two ways and turns off the first-boot upgrade", () => {
		const config = dokployCloudConfig(`${publicKey}\n`);

		expect(config.startsWith("#cloud-config\n")).toBe(true);
		const parsed = parse(config);
		expect(parsed).toMatchObject({
			disable_root: false,
			ssh_authorized_keys: [publicKey],
			package_update: false,
			package_upgrade: false,
			package_reboot_if_required: false,
		});
		expect(parsed.runcmd).toContain(
			`grep -qxF '${publicKey}' /root/.ssh/authorized_keys || echo '${publicKey}' >> /root/.ssh/authorized_keys`,
		);
	});

	it("refuses a key that could break out of the shell command", () => {
		expect(() =>
			dokployCloudConfig("ssh-ed25519 AAAA' ; rm -rf / ; echo '"),
		).toThrow(/unexpected format/);
	});
});
