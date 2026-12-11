import type { IncomingMessage, ServerResponse } from "node:http";
import { authenticateWorkflowRunner, IS_CLOUD } from "@dokploy/server";
import type { z } from "zod";
import { readBody, sendJson } from "../http";

type Runner = NonNullable<
	Awaited<ReturnType<typeof authenticateWorkflowRunner>>
>;

const DEFAULT_BODY_LIMIT = 1024 * 1024;

/** Shared plumbing for the runner endpoints: POST only, self-hosted only, bearer-token auth and body validation. */
export const runnerEndpoint =
	<T extends z.ZodTypeAny>(
		schema: T,
		handler: (args: {
			req: IncomingMessage;
			res: ServerResponse;
			body: z.infer<T>;
			runner: Runner;
			param: string;
		}) => Promise<void>,
		bodyLimit = DEFAULT_BODY_LIMIT,
	) =>
	async (req: IncomingMessage, res: ServerResponse, param: string) => {
		if (IS_CLOUD) return sendJson(res, 404, { message: "Not found" });
		if (req.method !== "POST") {
			return sendJson(res, 405, { message: "Method not allowed" });
		}
		const token = req.headers.authorization?.match(/^Bearer (.+)$/)?.[1];
		const runner = token ? await authenticateWorkflowRunner(token) : null;
		if (!runner) return sendJson(res, 401, { message: "Invalid runner token" });
		const read = await readBody(req, res, bodyLimit);
		if (!read) return;
		const parsed = schema.safeParse(read.body ?? {});
		if (!parsed.success) {
			return sendJson(res, 400, { message: parsed.error.message });
		}
		try {
			await handler({ req, res, body: parsed.data, runner, param });
		} catch (error) {
			const status =
				(error as { code?: string }).code === "NOT_FOUND" ? 404 : 500;
			sendJson(res, status, {
				message:
					error instanceof Error ? error.message : "Runner request failed",
			});
		}
	};
