import { recordRunnerEvents } from "@dokploy/server";
import { z } from "zod";
import { runnerEndpoint } from "@/server/utils/workflow-runner-api";
import { sendJson } from "../../http";

const schema = z.object({
	lines: z
		.array(
			z.object({
				stream: z.enum(["stdout", "stderr"]),
				line: z.string(),
			}),
		)
		.max(5000),
});

/** Receives a batch of act output; the response doubles as the runner's heartbeat and cancel signal. */
export default runnerEndpoint(
	schema,
	async ({ res, body, runner, param }) => {
		const result = await recordRunnerEvents(runner, param, body.lines);
		sendJson(res, 200, result);
	},
	10 * 1024 * 1024,
);
