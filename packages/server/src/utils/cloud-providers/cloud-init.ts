const SAFE_PUBLIC_KEY =
	/^(ssh-ed25519|ssh-rsa|ecdsa-sha2-nistp\d+) [A-Za-z0-9+/=]+( [A-Za-z0-9@._+-]+)?$/;

/**
 * Cloud-config for a server Dokploy creates or reinstalls. It puts the key in
 * root's authorized_keys twice over (cloud-init's own key handling and a
 * runcmd append), so the login works even if the provider's key injection
 * doesn't.
 *
 * It also turns off the first-boot package upgrade. Contabo's default config
 * runs a full dist-upgrade on first boot, which holds the dpkg lock for 5-6
 * minutes and then sits in needrestart; security updates are left to
 * unattended-upgrades instead.
 */
export const dokployCloudConfig = (publicKey: string) => {
	const key = publicKey.trim();
	if (!SAFE_PUBLIC_KEY.test(key)) {
		throw new Error("The SSH public key has an unexpected format");
	}
	return [
		"#cloud-config",
		"disable_root: false",
		"ssh_authorized_keys:",
		`  - ${key}`,
		"package_update: false",
		"package_upgrade: false",
		"package_reboot_if_required: false",
		"runcmd:",
		"  - mkdir -p /root/.ssh",
		"  - chmod 700 /root/.ssh",
		"  - touch /root/.ssh/authorized_keys",
		`  - "grep -qxF '${key}' /root/.ssh/authorized_keys || echo '${key}' >> /root/.ssh/authorized_keys"`,
		"  - chmod 600 /root/.ssh/authorized_keys",
		"",
	].join("\n");
};
