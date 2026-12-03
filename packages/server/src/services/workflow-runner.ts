import { createHash, randomBytes } from "node:crypto";
import { EventEmitter } from "node:events";
import path from "node:path";
import { db } from "@dokploy/server/db";
import {
	type apiCreateWorkflowRunner,
	type apiUpdateWorkflowRunner,
	workflowRepositories,
	workflowRunners,
	workflowRuns,
} from "@dokploy/server/db/schema";
import { TRPCError } from "@trpc/server";
import {
	and,
	desc,
	eq,
	inArray,
	isNotNull,
	isNull,
	lt,
	or,
	sql,
} from "drizzle-orm";
import type { z } from "zod";
import { BoatClient } from "../utils/boat/client";
import {
	buildActRunScript,
	DEFAULT_PLATFORM_IMAGES,
} from "../utils/workflows/act";
import { syncWorkflowCheckRun } from "../utils/workflows/check-runs";
import {
	prepareRunInputs,
	RunRecorder,
	workflowLogsDirectory,
} from "../utils/workflows/run-recorder";
import { findBoatSettings } from "./boat";
import { resolveWorkflowEnv } from "./workflow";
import { releaseBoatRunSandbox } from "./workflow-boat";

export type WorkflowRunner = typeof workflowRunners.$inferSelect;

const REGISTRATION_TOKEN_TTL_MS = 60 * 60 * 1000;
/** A runner that hasn't polled for this long is shown as offline. */
export const RUNNER_ONLINE_WINDOW_MS = 60 * 1000;
/** In-progress runs on a runner that has been silent this long are failed. */
const RUNNER_STALE_MS = 3 * 60 * 1000;

// Dev can evaluate this module more than once, so the emitter lives on globalThis.
const globalForRunners = globalThis as unknown as {
	__dokployRunnerRunsQueued?: EventEmitter;
};
globalForRunners.__dokployRunnerRunsQueued ??=
	new EventEmitter().setMaxListeners(0);
const runnerRunsQueued = globalForRunners.__dokployRunnerRunsQueued;

// A runner reports output or a heartbeat at least every 5s while it runs something.
const UNACKNOWLEDGED_CLAIM_MS = 60 * 1000;

// Claims this process handed to a long-lived runner, and the runs it has heard from since. A claim
// whose response never reached the runner leaves the run in progress with nobody running it.
const globalForClaims = globalThis as unknown as {
	__dokployRunnerHandedOut?: Set<string>;
	__dokployRunnerReported?: Set<string>;
};
globalForClaims.__dokployRunnerHandedOut ??= new Set();
globalForClaims.__dokployRunnerReported ??= new Set();
const handedOut = globalForClaims.__dokployRunnerHandedOut;
const reported = globalForClaims.__dokployRunnerReported;

/** Wakes runners waiting in a claim request, so they don't wait for the next poll. */
export const notifyRunnerRunQueued = () => runnerRunsQueued.emit("queued");

/** Resolves when a run may have become claimable, or after `ms` at the latest. */
export const waitForRunnerRunQueued = (ms: number) =>
	new Promise<void>((resolve) => {
		const done = () => {
			clearTimeout(timer);
			runnerRunsQueued.off("queued", done);
			resolve();
		};
		const timer = setTimeout(done, ms);
		runnerRunsQueued.on("queued", done);
	});

const generateToken = (prefix: string) =>
	`${prefix}_${randomBytes(32).toString("base64url")}`;

export const hashRunnerToken = (token: string) =>
	createHash("sha256").update(token).digest("hex");

export const isRunnerOnline = (runner: Pick<WorkflowRunner, "lastSeenAt">) =>
	!!runner.lastSeenAt &&
	Date.now() - Date.parse(runner.lastSeenAt) < RUNNER_ONLINE_WINDOW_MS;

const newRegistrationToken = () => {
	const token = generateToken("dkr_reg");
	return {
		token,
		registrationTokenHash: hashRunnerToken(token),
		registrationExpiresAt: new Date(
			Date.now() + REGISTRATION_TOKEN_TTL_MS,
		).toISOString(),
	};
};

const normalizeLabels = (labels: string[]) => [
	...new Set(labels.map((label) => label.trim()).filter(Boolean)),
];

export const findWorkflowRunners = async (organizationId: string) => {
	const runners = await db.query.workflowRunners.findMany({
		where: and(
			eq(workflowRunners.organizationId, organizationId),
			isNull(workflowRunners.ephemeralRunId),
		),
		orderBy: desc(workflowRunners.createdAt),
	});
	const active = runners.length
		? await db.query.workflowRuns.findMany({
				where: and(
					eq(workflowRuns.status, "in_progress"),
					inArray(
						workflowRuns.workflowRunnerId,
						runners.map((runner) => runner.workflowRunnerId),
					),
				),
				columns: {
					workflowRunId: true,
					workflowRunnerId: true,
					workflowName: true,
					runNumber: true,
				},
			})
		: [];
	return runners.map(({ tokenHash, registrationTokenHash, ...runner }) => ({
		...runner,
		registered: !!tokenHash,
		online: isRunnerOnline(runner),
		currentRun:
			active.find((run) => run.workflowRunnerId === runner.workflowRunnerId) ??
			null,
	}));
};

export const findOwnedRunner = async (
	workflowRunnerId: string,
	organizationId: string,
) => {
	const runner = await db.query.workflowRunners.findFirst({
		where: and(
			eq(workflowRunners.workflowRunnerId, workflowRunnerId),
			eq(workflowRunners.organizationId, organizationId),
			isNull(workflowRunners.ephemeralRunId),
		),
	});
	if (!runner) {
		throw new TRPCError({ code: "NOT_FOUND", message: "Runner not found" });
	}
	return runner;
};

const assertRepositoriesInOrganization = async (
	repositoryIds: string[],
	organizationId: string,
) => {
	if (repositoryIds.length === 0) return;
	const found = await db.query.workflowRepositories.findMany({
		where: and(
			eq(workflowRepositories.organizationId, organizationId),
			inArray(workflowRepositories.workflowRepositoryId, repositoryIds),
		),
		columns: { workflowRepositoryId: true },
	});
	if (found.length !== new Set(repositoryIds).size) {
		throw new TRPCError({ code: "BAD_REQUEST", message: "Unknown repository" });
	}
};

/** Creates a runner and returns its one-time registration token, which is never stored in plain text. */
export const createWorkflowRunner = async (
	input: z.infer<typeof apiCreateWorkflowRunner>,
	organizationId: string,
) => {
	await assertRepositoriesInOrganization(
		input.allowedRepositoryIds,
		organizationId,
	);
	const { token, ...registration } = newRegistrationToken();
	const [runner] = await db
		.insert(workflowRunners)
		.values({
			organizationId,
			name: input.name,
			labels: normalizeLabels(input.labels),
			allowedRepositoryIds: input.allowedRepositoryIds,
			...registration,
		})
		.returning();
	return {
		workflowRunnerId: runner!.workflowRunnerId,
		registrationToken: token,
	};
};

export const updateWorkflowRunner = async (
	input: z.infer<typeof apiUpdateWorkflowRunner>,
	organizationId: string,
) => {
	await findOwnedRunner(input.workflowRunnerId, organizationId);
	await assertRepositoriesInOrganization(
		input.allowedRepositoryIds,
		organizationId,
	);
	await db
		.update(workflowRunners)
		.set({
			name: input.name,
			labels: normalizeLabels(input.labels),
			allowedRepositoryIds: input.allowedRepositoryIds,
		})
		.where(eq(workflowRunners.workflowRunnerId, input.workflowRunnerId));
};

/** Issues a fresh registration token; registering with it replaces the runner's current credential. */
export const regenerateRunnerRegistration = async (
	workflowRunnerId: string,
	organizationId: string,
) => {
	await findOwnedRunner(workflowRunnerId, organizationId);
	const { token, ...registration } = newRegistrationToken();
	await db
		.update(workflowRunners)
		.set(registration)
		.where(eq(workflowRunners.workflowRunnerId, workflowRunnerId));
	return { registrationToken: token };
};

export const removeWorkflowRunner = async (
	workflowRunnerId: string,
	organizationId: string,
) => {
	const runner = await findOwnedRunner(workflowRunnerId, organizationId);
	await db
		.delete(workflowRunners)
		.where(eq(workflowRunners.workflowRunnerId, workflowRunnerId));
	return runner;
};

/** Swaps a one-time registration token for the runner's long-lived credential. */
export const registerWorkflowRunner = async ({
	registrationToken,
	os,
	arch,
	version,
}: {
	registrationToken: string;
	os?: string;
	arch?: string;
	version?: string;
}) => {
	const runner = await db.query.workflowRunners.findFirst({
		where: eq(
			workflowRunners.registrationTokenHash,
			hashRunnerToken(registrationToken),
		),
	});
	if (
		!runner?.registrationExpiresAt ||
		Date.parse(runner.registrationExpiresAt) < Date.now()
	) {
		return null;
	}
	const token = generateToken("dkr");
	await db
		.update(workflowRunners)
		.set({
			tokenHash: hashRunnerToken(token),
			registrationTokenHash: null,
			registrationExpiresAt: null,
			lastSeenAt: new Date().toISOString(),
			os: os ?? null,
			arch: arch ?? null,
			version: version ?? null,
		})
		.where(eq(workflowRunners.workflowRunnerId, runner.workflowRunnerId));
	return {
		workflowRunnerId: runner.workflowRunnerId,
		name: runner.name,
		labels: runner.labels,
		token,
	};
};

export const authenticateWorkflowRunner = async (token: string) => {
	const runner = await db.query.workflowRunners.findFirst({
		where: eq(workflowRunners.tokenHash, hashRunnerToken(token)),
	});
	if (!runner) return null;
	await db
		.update(workflowRunners)
		.set({ lastSeenAt: new Date().toISOString() })
		.where(eq(workflowRunners.workflowRunnerId, runner.workflowRunnerId));
	return runner;
};

/** Labels a runner serves that aren't Linux runner images run directly on the runner's machine. */
export const runnerPlatformImages = (labels: string[]) =>
	Object.fromEntries(
		labels
			.filter(
				(label) =>
					label === "self-hosted" || !(label in DEFAULT_PLATFORM_IMAGES),
			)
			.map((label) => [label, "-self-hosted"]),
	);

/** Whether some runner in the organization could take a run with these runs-on labels. */
export const hasMatchingRunner = async ({
	organizationId,
	workflowRepositoryId,
	runsOn,
}: {
	organizationId: string;
	workflowRepositoryId: string;
	runsOn: string[];
}) => {
	if (runsOn.length === 0) return false;
	const [match] = await db
		.select({ workflowRunnerId: workflowRunners.workflowRunnerId })
		.from(workflowRunners)
		.where(
			and(
				eq(workflowRunners.organizationId, organizationId),
				isNull(workflowRunners.ephemeralRunId),
				sql`${workflowRunners.labels} && ${sql.param(runsOn)}::text[]`,
				sql`(cardinality(${workflowRunners.allowedRepositoryIds}) = 0 OR ${workflowRepositoryId} = ANY(${workflowRunners.allowedRepositoryIds}))`,
			),
		)
		.limit(1);
	return !!match;
};

type ActiveRecording = { recorder: RunRecorder };

// Recorders hold parsing state between a runner's event batches, so they live for the whole run.
const globalForRecorders = globalThis as unknown as {
	__dokployRunnerRecorders?: Map<string, Promise<ActiveRecording | null>>;
};
globalForRecorders.__dokployRunnerRecorders ??= new Map();
const recorders = globalForRecorders.__dokployRunnerRecorders;

const recordingFor = (workflowRunId: string) => {
	let entry = recorders.get(workflowRunId);
	if (!entry) {
		entry = (async () => {
			const recorder = await RunRecorder.resume(workflowRunId);
			if (!recorder) return null;
			// After a Dokploy restart the original installation token is unknown, but configured secrets can still be masked.
			const { secrets } = await resolveWorkflowEnv(
				recorder.run.workflowRepositoryId,
			);
			recorder.setMaskValues(Object.values(secrets));
			return { recorder };
		})();
		recorders.set(workflowRunId, entry);
	}
	return entry;
};

export type PreparedRunnerScript = { script: string; maskValues: string[] };

type EphemeralRun = {
	recorder: RunRecorder;
	prepared: Promise<PreparedRunnerScript>;
	onClaim: () => void;
	claimed?: boolean;
};

// The executor that created a Boat run's sandbox hands its recorder and prepared script to the claim.
const globalForEphemeral = globalThis as unknown as {
	__dokployEphemeralRuns?: Map<string, EphemeralRun>;
};
globalForEphemeral.__dokployEphemeralRuns ??= new Map();
const ephemeralRuns = globalForEphemeral.__dokployEphemeralRuns;

export const registerEphemeralRun = (
	workflowRunId: string,
	run: EphemeralRun,
) => ephemeralRuns.set(workflowRunId, run);

export const unregisterEphemeralRun = (workflowRunId: string) =>
	ephemeralRuns.delete(workflowRunId);

/** A runner credential that can only claim one Boat run, for the sandbox created for that run. */
export const createEphemeralRunner = async (values: {
	organizationId: string;
	workflowRunId: string;
	name: string;
	labels: string[];
}) => {
	const token = generateToken("dkr");
	const [runner] = await db
		.insert(workflowRunners)
		.values({
			organizationId: values.organizationId,
			name: values.name,
			labels: values.labels,
			tokenHash: hashRunnerToken(token),
			ephemeralRunId: values.workflowRunId,
		})
		.returning();
	return { runner: runner!, token };
};

/** Deletes a Boat run's sandbox, then its one-run runner. Safe to call more than once. */
export const releaseEphemeralRunner = async (workflowRunId: string) => {
	const runner = await db.query.workflowRunners.findFirst({
		where: eq(workflowRunners.ephemeralRunId, workflowRunId),
		columns: { workflowRunnerId: true, organizationId: true },
	});
	if (!runner) return;
	const run = await db.query.workflowRuns.findFirst({
		where: eq(workflowRuns.workflowRunId, workflowRunId),
		columns: { boatSandboxId: true },
	});
	const settings = await findBoatSettings(runner.organizationId);
	// The runner row is what the cleanup sweep finds, so it goes only once the sandbox is gone.
	if (settings) {
		await releaseBoatRunSandbox(
			new BoatClient(settings.apiKey),
			workflowRunId,
			run?.boatSandboxId ?? null,
		);
	}
	await db
		.delete(workflowRunners)
		.where(eq(workflowRunners.workflowRunnerId, runner.workflowRunnerId));
};

/** Releases one-run runners whose run is over, e.g. because Dokploy stopped before cleaning up after it. */
export const releaseFinishedEphemeralRunners = async () => {
	const leftovers = await db
		.select({ ephemeralRunId: workflowRunners.ephemeralRunId })
		.from(workflowRunners)
		.leftJoin(
			workflowRuns,
			eq(workflowRuns.workflowRunId, workflowRunners.ephemeralRunId),
		)
		.where(
			and(
				isNotNull(workflowRunners.ephemeralRunId),
				sql`${workflowRuns.status} IS DISTINCT FROM 'in_progress'`,
			),
		);
	for (const { ephemeralRunId } of leftovers) {
		await releaseEphemeralRunner(ephemeralRunId!).catch((error) =>
			console.error(
				`Failed to release the Boat sandbox of run ${ephemeralRunId}`,
				error,
			),
		);
	}
};

const releaseEphemeralRunnerInBackground = (workflowRunId: string) =>
	releaseEphemeralRunner(workflowRunId).catch((error) =>
		console.error(
			`Failed to release the Boat sandbox of run ${workflowRunId}`,
			error,
		),
	);

const claimEphemeralRun = async (runner: WorkflowRunner) => {
	const workflowRunId = runner.ephemeralRunId!;
	const pending = ephemeralRuns.get(workflowRunId);
	if (!pending) {
		// Dokploy restarted and lost the prepared script. A one-run runner only claims while idle, so a
		// run assigned to it never started; startup has already failed runs that weren't assigned.
		const run = await db.query.workflowRuns.findFirst({
			where: eq(workflowRuns.workflowRunId, workflowRunId),
			columns: { status: true, workflowRunnerId: true },
		});
		if (
			run?.status === "in_progress" &&
			run.workflowRunnerId === runner.workflowRunnerId
		) {
			await finishRunnerRun(workflowRunId, {
				exitCode: 1,
				cancelled: false,
				errorMessage:
					"Dokploy restarted before the run's script reached its Boat sandbox. Re-run it.",
			});
			releaseEphemeralRunnerInBackground(workflowRunId);
		}
		return null;
	}
	// The same runner may claim again, e.g. when the first claim's response never reached it.
	const [claimed] = await db
		.update(workflowRuns)
		.set({ workflowRunnerId: runner.workflowRunnerId })
		.where(
			and(
				eq(workflowRuns.workflowRunId, workflowRunId),
				eq(workflowRuns.status, "in_progress"),
				or(
					isNull(workflowRuns.workflowRunnerId),
					eq(workflowRuns.workflowRunnerId, runner.workflowRunnerId),
				),
			),
		)
		.returning({ workflowRunId: workflowRuns.workflowRunId });
	if (!claimed) return null;

	const { recorder } = pending;
	if (!pending.claimed) {
		pending.claimed = true;
		recorders.set(workflowRunId, Promise.resolve({ recorder }));
		await recorder.mark("connected");
		pending.onClaim();
	}
	let prepared: PreparedRunnerScript;
	try {
		prepared = await pending.prepared;
	} catch (error) {
		await finishRunnerRun(workflowRunId, {
			exitCode: 1,
			cancelled: false,
			errorMessage: error instanceof Error ? error.message : String(error),
		});
		return null;
	}
	// The run may have been cancelled or failed while its inputs were being prepared.
	const current = await db.query.workflowRuns.findFirst({
		where: eq(workflowRuns.workflowRunId, workflowRunId),
		columns: { status: true, cancelRequested: true },
	});
	if (current?.status !== "in_progress" || current.cancelRequested) return null;
	return {
		workflowRunId,
		workflowName: recorder.run.workflowName,
		runNumber: recorder.run.runNumber,
		repository: `${recorder.run.repository.owner}/${recorder.run.repository.repository}`,
		...prepared,
	};
};

/** Records a run's result through its shared recorder: from the runner, or for it when it can't report. */
export const finishRunnerRun = async (
	workflowRunId: string,
	result: { exitCode: number; cancelled: boolean; errorMessage: string | null },
) => {
	// Overlapping finishers share the cached recorder, whose finish() runs once, so it's dropped only afterwards.
	const recording = await recordingFor(workflowRunId);
	try {
		await recording?.recorder.finish(result);
	} finally {
		recorders.delete(workflowRunId);
		handedOut.delete(workflowRunId);
		reported.delete(workflowRunId);
	}
};

/**
 * A long-lived runner asks for work only when it's idle, so a run still in progress on it was lost:
 * its claim response never arrived, or the runner restarted mid-run. A run it never reported on is
 * handed over again; one it had started is failed rather than started a second time. After a
 * Dokploy restart there's no telling which, so those fail too.
 */
const recoverLostRunnerRun = async (runner: WorkflowRunner) => {
	const lost = await db.query.workflowRuns.findMany({
		where: and(
			eq(workflowRuns.status, "in_progress"),
			eq(workflowRuns.workflowRunnerId, runner.workflowRunnerId),
			lt(
				workflowRuns.startedAt,
				new Date(Date.now() - UNACKNOWLEDGED_CLAIM_MS).toISOString(),
			),
		),
		columns: { workflowRunId: true, cancelRequested: true },
		orderBy: workflowRuns.startedAt,
	});
	for (const run of lost) {
		const neverStarted =
			handedOut.has(run.workflowRunId) && !reported.has(run.workflowRunId);
		if (neverStarted && !run.cancelRequested) return run.workflowRunId;
		await finishRunnerRun(run.workflowRunId, {
			exitCode: 1,
			cancelled: run.cancelRequested,
			errorMessage: run.cancelRequested
				? null
				: `Runner ${runner.name} stopped running this run without reporting a result; it may have restarted.`,
		});
		notifyRunnerRunQueued();
	}
	return null;
};

/** Atomically assigns the oldest queued run this runner can take, and returns the script to run it. */
export const claimRunForRunner = async (
	runner: WorkflowRunner,
	workDir: string,
) => {
	if (runner.ephemeralRunId) return claimEphemeralRun(runner);
	const lost = await recoverLostRunnerRun(runner);
	if (lost) return handOverRunnerRun(runner, lost, workDir, true);
	const claimed = await db.execute<{ workflowRunId: string }>(sql`
		UPDATE ${workflowRuns}
		SET "status" = 'in_progress',
			"workflowRunnerId" = ${runner.workflowRunnerId},
			"startedAt" = ${new Date().toISOString()},
			"errorMessage" = NULL
		WHERE "workflowRunId" = (
			SELECT r."workflowRunId"
			FROM ${workflowRuns} r
			JOIN ${workflowRepositories} repo ON repo."workflowRepositoryId" = r."workflowRepositoryId"
			WHERE r."status" = 'queued'
				AND r."requiresRunner"
				AND repo."organizationId" = ${runner.organizationId}
				AND r."runsOn" && ${sql.param(runner.labels)}::text[]
				AND (cardinality(${sql.param(runner.allowedRepositoryIds)}::text[]) = 0
					OR r."workflowRepositoryId" = ANY(${sql.param(runner.allowedRepositoryIds)}::text[]))
				AND NOT EXISTS (
					SELECT 1 FROM ${workflowRuns} other
					WHERE other."status" = 'in_progress'
						AND other."concurrencyGroup" IS NOT NULL
						AND other."concurrencyGroup" = r."concurrencyGroup"
						AND other."workflowRepositoryId" = r."workflowRepositoryId"
				)
			ORDER BY r."createdAt"
			LIMIT 1
			FOR UPDATE OF r SKIP LOCKED
		)
		RETURNING "workflowRunId"
	`);
	const workflowRunId = claimed[0]?.workflowRunId;
	if (!workflowRunId) return null;

	await db
		.update(workflowRuns)
		.set({
			logPath: path.join(workflowLogsDirectory(workflowRunId), "run.log"),
		})
		.where(eq(workflowRuns.workflowRunId, workflowRunId));
	syncWorkflowCheckRun(workflowRunId);
	recorders.delete(workflowRunId);
	return handOverRunnerRun(runner, workflowRunId, workDir, false);
};

/** Builds the script for a run claimed by a long-lived runner. */
const handOverRunnerRun = async (
	runner: WorkflowRunner,
	workflowRunId: string,
	workDir: string,
	again: boolean,
) => {
	const recording = await recordingFor(workflowRunId);
	if (!recording) return null;
	const { recorder } = recording;
	try {
		const { scriptInput, maskValues } = await prepareRunInputs(recorder.run);
		recorder.setMaskValues(maskValues);
		if (again) {
			recorder.log(
				`Runner ${runner.name} didn't receive this run, so it's being handed over again`,
			);
		} else {
			await recorder.mark("inputs_ready");
		}
		recorder.log(
			`Running ${recorder.run.workflowPath} at ${recorder.run.sha.slice(0, 7)} on runner ${runner.name}`,
		);
		const script = buildActRunScript({
			...scriptInput,
			baseDir: workDir,
			platformImages: runnerPlatformImages(runner.labels),
		});
		handedOut.add(workflowRunId);
		return {
			workflowRunId,
			workflowName: recorder.run.workflowName,
			runNumber: recorder.run.runNumber,
			repository: `${recorder.run.repository.owner}/${recorder.run.repository.repository}`,
			script,
			maskValues,
		};
	} catch (error) {
		await completeRunnerRun(runner, workflowRunId, {
			exitCode: 1,
			errorMessage: error instanceof Error ? error.message : String(error),
		});
		return null;
	}
};

const findRunnerRun = async (runner: WorkflowRunner, workflowRunId: string) => {
	const run = await db.query.workflowRuns.findFirst({
		where: and(
			eq(workflowRuns.workflowRunId, workflowRunId),
			eq(workflowRuns.workflowRunnerId, runner.workflowRunnerId),
		),
		columns: { status: true, cancelRequested: true },
	});
	if (!run) {
		throw new TRPCError({ code: "NOT_FOUND", message: "Run not found" });
	}
	return run;
};

export type RunnerOutputLine = { stream: "stdout" | "stderr"; line: string };

/** Records a batch of output from a runner and tells it whether the run was cancelled. */
export const recordRunnerEvents = async (
	runner: WorkflowRunner,
	workflowRunId: string,
	lines: RunnerOutputLine[],
) => {
	const run = await findRunnerRun(runner, workflowRunId);
	if (run.status !== "in_progress") return { cancel: true };
	reported.add(workflowRunId);
	const recording = await recordingFor(workflowRunId);
	if (!recording) return { cancel: true };
	if (run.cancelRequested) recording.recorder.markAborting();
	for (const { stream, line } of lines) {
		recording.recorder.pushLines(stream, [line]);
	}
	await recording.recorder.flush();
	return { cancel: run.cancelRequested };
};

export const completeRunnerRun = async (
	runner: WorkflowRunner,
	workflowRunId: string,
	{
		exitCode,
		errorMessage = null,
	}: { exitCode: number; errorMessage?: string | null },
) => {
	const run = await findRunnerRun(runner, workflowRunId);
	if (run.status !== "in_progress") return;
	await finishRunnerRun(workflowRunId, {
		exitCode,
		cancelled: run.cancelRequested,
		errorMessage,
	});
	// A queued run in the same concurrency group can be claimed now.
	notifyRunnerRunQueued();
	if (runner.ephemeralRunId) releaseEphemeralRunnerInBackground(workflowRunId);
};

/** Fails in-progress runs whose runner stopped polling, e.g. because the machine went to sleep or lost its connection. */
export const failStaleRunnerRuns = async () => {
	const cutoff = new Date(Date.now() - RUNNER_STALE_MS).toISOString();
	const stale = await db
		.select({
			workflowRunId: workflowRuns.workflowRunId,
			workflowRunnerId: workflowRuns.workflowRunnerId,
			runnerName: workflowRunners.name,
		})
		.from(workflowRuns)
		.innerJoin(
			workflowRunners,
			eq(workflowRuns.workflowRunnerId, workflowRunners.workflowRunnerId),
		)
		.where(
			and(
				eq(workflowRuns.status, "in_progress"),
				isNotNull(workflowRuns.workflowRunnerId),
				lt(workflowRunners.lastSeenAt, cutoff),
			),
		);
	for (const { workflowRunId, runnerName, workflowRunnerId } of stale) {
		// Finishing earlier stale runs takes time, during which this runner may have reported in.
		const runner = await db.query.workflowRunners.findFirst({
			where: eq(workflowRunners.workflowRunnerId, workflowRunnerId!),
			columns: { lastSeenAt: true },
		});
		if (runner?.lastSeenAt && runner.lastSeenAt >= cutoff) continue;
		await finishRunnerRun(workflowRunId, {
			exitCode: 1,
			cancelled: false,
			errorMessage: `Runner ${runnerName} stopped responding.`,
		});
		releaseEphemeralRunnerInBackground(workflowRunId);
	}
};
