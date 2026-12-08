import { completeRunnerRun } from "@dokploy/server";
import { z } from "zod";
import { runnerEndpoint } from "@/server/utils/workflow-runner-api";
import { sendJson } from "../../http";

const schema = z.object({
	exitCode: z.number().int(),
	errorMessage: z.string().max(10_000).nullable().optional(),
});

export default runnerEndpoint(schema, async ({ res, body, runner, param }) => {
	await completeRunnerRun(runner, param, body);
	sendJson(res, 200, { ok: true });
});
