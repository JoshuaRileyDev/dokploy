import type { IncomingMessage, ServerResponse } from "node:http";
import { IS_CLOUD, registerWorkflowRunner } from "@dokploy/server";
import { z } from "zod";
import { readBody, sendJson } from "../../http";

const schema = z.object({
	registrationToken: z.string().min(1),
	os: z.string().max(50).optional(),
	arch: z.string().max(50).optional(),
	version: z.string().max(50).optional(),
});

export default async function handler(
	req: IncomingMessage,
	res: ServerResponse,
) {
	if (IS_CLOUD) return sendJson(res, 404, { message: "Not found" });
	if (req.method !== "POST") {
		return sendJson(res, 405, { message: "Method not allowed" });
	}
	const read = await readBody(req, res, 1024 * 1024);
	if (!read) return;
	const parsed = schema.safeParse(read.body ?? {});
	if (!parsed.success) {
		return sendJson(res, 400, { message: parsed.error.message });
	}
	const registered = await registerWorkflowRunner(parsed.data);
	if (!registered) {
		return sendJson(res, 401, {
			message: "Registration token is invalid or has expired",
		});
	}
	return sendJson(res, 200, registered);
}
