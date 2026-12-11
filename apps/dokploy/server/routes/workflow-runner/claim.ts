import { claimRunForRunner, waitForRunnerRunQueued } from "@dokploy/server";
import { z } from "zod";
import { runnerEndpoint } from "@/server/utils/workflow-runner-api";
import { sendJson } from "../../http";

// Runs queued by this process wake the request at once; polling covers runs that become claimable
// any other way, such as a concurrency group freeing up after a cancel.
const POLL_INTERVAL_MS = 2000;

const schema = z.object({
	workDir: z.string().min(1).max(500),
	waitSeconds: z.number().int().min(0).max(25).default(20),
});

/** Long-polls for a run: holds the request open up to waitSeconds so idle runners don't hammer Dokploy. */
export default runnerEndpoint(schema, async ({ res, body, runner }) => {
	const deadline = Date.now() + body.waitSeconds * 1000;
	let closed = false;
	// req's "close" has already fired by now (once the body was read), so only res reports a runner
	// that went away; claiming a run for it would hand the run to nobody.
	res.on("close", () => {
		if (!res.writableEnded) closed = true;
	});
	while (!closed) {
		const claimed = await claimRunForRunner(runner, body.workDir);
		if (claimed) return sendJson(res, 200, { run: claimed });
		if (Date.now() >= deadline) break;
		await waitForRunnerRunQueued(
			Math.min(POLL_INTERVAL_MS, deadline - Date.now()),
		);
	}
	if (!closed) sendJson(res, 200, { run: null });
});
