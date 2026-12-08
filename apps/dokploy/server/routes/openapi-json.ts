import type { IncomingMessage, ServerResponse } from "node:http";
import { buildOpenApiDocument } from "@/server/api/openapi";
import { appRouter } from "@/server/api/root";
import { sendJson } from "../http";

// Public on purpose: the spec is derived from code (the same document is in
// the repo), and every route it describes still requires an API key or
// session. It is generated once per process so anonymous requests can't
// repeatedly trigger the expensive generation.
let cachedDocument: string | undefined;

const buildDocument = () => {
	const document = buildOpenApiDocument({
		title: "Dokploy API",
		// The exact version is left out so the spec can't fingerprint an instance.
		version: "1.0.0",
		// Relative, so a spoofed Host header can't point clients (and their API
		// keys) at another server.
		baseUrl: "/api",
		tags: Object.keys(appRouter._def.record),
	});

	document.info = {
		title: "Dokploy API",
		description:
			"API for this Dokploy instance. Every endpoint requires an API key in the x-api-key header; generate one under Settings > Profile > API Keys.",
		version: "1.0.0",
	};
	document.security = [{ apiKey: [] }];

	return JSON.stringify(document);
};

export default function handler(req: IncomingMessage, res: ServerResponse) {
	if (req.method !== "GET" && req.method !== "HEAD") {
		res.setHeader("Allow", "GET, HEAD");
		return sendJson(res, 405, { message: "Method not allowed" });
	}

	cachedDocument ??= buildDocument();

	res.writeHead(200, {
		"Content-Type": "application/json; charset=utf-8",
		"Cache-Control": "public, max-age=300",
		"Access-Control-Allow-Origin": "*",
	});
	res.end(req.method === "HEAD" ? undefined : cachedDocument);
}
