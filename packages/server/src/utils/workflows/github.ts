import type { Octokit } from "octokit";
import {
	type ParsedWorkflow,
	parseWorkflow,
	WorkflowParseError,
} from "./parser";

export type WorkflowSourceType = "github" | "dokploy";

export const WORKFLOW_DIRECTORIES: Record<WorkflowSourceType, string> = {
	github: ".github/workflows",
	dokploy: ".dokploy/workflows",
};

export type WorkflowFile = {
	path: string;
	source: WorkflowSourceType;
	sha: string;
	content: string;
};

export type LoadedWorkflow = WorkflowFile & {
	parsed: ParsedWorkflow | null;
	parseError: string | null;
};

const isNotFound = (error: unknown) =>
	typeof error === "object" &&
	error !== null &&
	"status" in error &&
	(error as { status: number }).status === 404;

const isWorkflowFile = (name: string) =>
	name.endsWith(".yml") || name.endsWith(".yaml");

const listDirectory = async (
	octokit: Octokit,
	owner: string,
	repo: string,
	path: string,
	ref: string,
) => {
	try {
		const { data } = await octokit.rest.repos.getContent({
			owner,
			repo,
			path,
			ref,
		});
		return Array.isArray(data)
			? data.filter(
					(entry) => entry.type === "file" && isWorkflowFile(entry.name),
				)
			: [];
	} catch (error) {
		if (isNotFound(error)) return [];
		throw error;
	}
};

// A run reads its workflow file again at the commit the trigger just read it at, and GitHub's
// contents API takes a second or more. A file at a commit SHA never changes, so it's kept briefly.
const WORKFLOW_FILE_CACHE_MS = 15 * 60 * 1000;
const COMMIT_SHA = /^[0-9a-f]{40}$/;
const globalForWorkflowFiles = globalThis as unknown as {
	__dokployWorkflowFiles?: Map<string, { content: string; storedAt: number }>;
};
globalForWorkflowFiles.__dokployWorkflowFiles ??= new Map();
const workflowFiles = globalForWorkflowFiles.__dokployWorkflowFiles;

export const readWorkflowFile = async (
	octokit: Octokit,
	owner: string,
	repo: string,
	path: string,
	ref: string,
) => {
	const key = COMMIT_SHA.test(ref)
		? `${octokit.request.endpoint.DEFAULTS.baseUrl}|${owner}/${repo}|${ref}|${path}`
		: null;
	const now = Date.now();
	const cached = key ? workflowFiles.get(key) : undefined;
	if (cached && now - cached.storedAt < WORKFLOW_FILE_CACHE_MS) {
		return cached.content;
	}
	const { data } = await octokit.rest.repos.getContent({
		owner,
		repo,
		path,
		ref,
	});
	if (Array.isArray(data) || data.type !== "file" || !("content" in data)) {
		throw new Error(`${path} is not a file`);
	}
	const content = Buffer.from(data.content, "base64").toString("utf8");
	if (key) {
		for (const [stored, entry] of workflowFiles) {
			if (now - entry.storedAt >= WORKFLOW_FILE_CACHE_MS) {
				workflowFiles.delete(stored);
			}
		}
		workflowFiles.set(key, { content, storedAt: now });
	}
	return content;
};

export const fetchWorkflowFiles = async ({
	octokit,
	owner,
	repo,
	ref,
	sources,
}: {
	octokit: Octokit;
	owner: string;
	repo: string;
	ref: string;
	sources: WorkflowSourceType[];
}): Promise<WorkflowFile[]> => {
	const perSource = await Promise.all(
		sources.map(async (source) => {
			const entries = await listDirectory(
				octokit,
				owner,
				repo,
				WORKFLOW_DIRECTORIES[source],
				ref,
			);
			return Promise.all(
				entries.map(async (entry) => ({
					path: entry.path,
					source,
					sha: entry.sha,
					content: await readWorkflowFile(
						octokit,
						owner,
						repo,
						entry.path,
						ref,
					),
				})),
			);
		}),
	);
	return perSource.flat();
};

const fileStem = (path: string) =>
	path
		.split("/")
		.pop()
		?.replace(/\.ya?ml$/, "") ?? path;

export const loadWorkflow = (file: WorkflowFile): LoadedWorkflow => {
	try {
		return {
			...file,
			parsed: parseWorkflow(file.content, fileStem(file.path)),
			parseError: null,
		};
	} catch (error) {
		if (error instanceof WorkflowParseError) {
			return { ...file, parsed: null, parseError: error.message };
		}
		throw error;
	}
};
