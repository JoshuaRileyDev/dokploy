import {
	CONNECT_TOKEN_TTL_SECONDS,
	createConnectToken,
	createSshKey,
	defaultCommand,
	deleteServer,
	findCloudServerByServerId,
	findCloudServerIds,
	findPlanServersByUserId,
	findServerById,
	findUserById,
	forgetServerStorage,
	generateSSHKey,
	getAccessibleServerIds,
	getMetricsOrigin,
	getPostHogSessionId,
	getPublicIpWithFallback,
	getServerCloudVolumes,
	getServerRoleUsage,
	getServerServices,
	getServerStorage,
	getServicesByServerId,
	haveActiveServices,
	IS_CLOUD,
	redactServerSshKey,
	removeDeploymentsByServerId,
	removeServerVectorAgent,
	serverAudit,
	serverSetup,
	serverValidate,
	setupMonitoring,
	updateServerById,
	updateUser,
} from "@dokploy/server";
import { db } from "@dokploy/server/db";
import { providerFetch } from "@dokploy/server/services/logs-and-metrics/provider-fetch";
import {
	findMemberByUserId,
	hasPermission,
} from "@dokploy/server/services/permission";
import { hasValidLicense } from "@dokploy/server/services/proprietary/license-key";
import { findSSHKeyById } from "@dokploy/server/services/ssh-key";
import { TRPCError } from "@trpc/server";
import { observable } from "@trpc/server/observable";
import {
	and,
	arrayContains,
	desc,
	eq,
	getTableColumns,
	isNotNull,
	notInArray,
	sql,
} from "drizzle-orm";
import { z } from "zod";
import {
	createTRPCRouter,
	protectedProcedure,
	requireSensitiveVerification,
	withPermission,
} from "@/server/api/trpc";
import { audit } from "@/server/api/utils/audit";
import {
	apiCreateServer,
	apiFindOneServer,
	apiGenerateConnectCommand,
	apiRemoveServer,
	apiUpdateServer,
	apiUpdateServerBuildsConcurrency,
	apiUpdateServerMonitoring,
	applications,
	boatBuildMachines,
	compose,
	describeRoleRemovalBlockers,
	legacyServerType,
	mariadb,
	mongo,
	mysql,
	postgres,
	redis,
	resolveServerRoles,
	type ServerRole,
	server,
} from "@/server/db/schema";
import { updateServersBasedOnQuantity } from "@/server/routes/stripe/webhook";
import {
	canOwnerCreateMoreServers,
	createServerWithSideEffects,
	readServerSetupLog,
} from "@/server/utils/connect-server";
import { applyDockerCleanupSchedule } from "@/server/utils/docker-cleanup";

// Users without server.read only get what the server pickers render
const toServerOptions = async (
	ctx: Parameters<typeof hasPermission>[0],
	servers: (typeof server.$inferSelect)[],
) => {
	await findMemberByUserId(ctx.user.id, ctx.session.activeOrganizationId);
	if (await hasPermission(ctx, { server: ["read"] })) {
		return servers;
	}
	return servers.map(({ serverId, name, ipAddress }) => ({
		serverId,
		name,
		ipAddress,
	}));
};

const validateServerRoles = (roles: ServerRole[] | undefined) => {
	// Workflows run arbitrary repository code, so they are a self-hosted-only feature.
	if (IS_CLOUD && roles?.includes("workflow")) {
		throw new TRPCError({
			code: "BAD_REQUEST",
			message: "Workflow servers are not available on Dokploy Cloud",
		});
	}
	return roles;
};

const findServersWithRole = async (
	ctx: Parameters<typeof toServerOptions>[0] & {
		session: { userId: string; activeOrganizationId: string };
	},
	role: ServerRole,
) => {
	const accessibleIds = await getAccessibleServerIds(ctx.session);

	const result = await db.query.server.findMany({
		orderBy: desc(server.createdAt),
		where: and(
			isNotNull(server.sshKeyId),
			eq(server.organizationId, ctx.session.activeOrganizationId),
			arrayContains(server.serverRoles, [role]),
			IS_CLOUD ? eq(server.serverStatus, "active") : undefined,
			// Boat pool machines sleep between builds and are assigned per build, so they can't be picked directly.
			notInArray(
				server.serverId,
				db
					.select({ serverId: boatBuildMachines.serverId })
					.from(boatBuildMachines),
			),
		),
	});
	return toServerOptions(
		ctx,
		result.filter((s) => accessibleIds.has(s.serverId)),
	);
};

const filterAccessibleServices = async <T extends { id: string }>(
	ctx: {
		user: { id: string; role: string };
		session: { activeOrganizationId: string };
	},
	services: T[],
) => {
	if (ctx.user.role === "owner" || ctx.user.role === "admin") return services;
	const { accessedServices } = await findMemberByUserId(
		ctx.user.id,
		ctx.session.activeOrganizationId,
	);
	return services.filter((service) => accessedServices.includes(service.id));
};

const assertSshKeyInOrganization = async (
	sshKeyId: string | null | undefined,
	organizationId: string,
) => {
	if (!sshKeyId) return;
	const sshKey = await findSSHKeyById(sshKeyId);
	if (sshKey.organizationId !== organizationId) {
		throw new TRPCError({
			code: "UNAUTHORIZED",
			message: "You are not authorized to use this SSH key",
		});
	}
};

export const serverRouter = createTRPCRouter({
	create: withPermission("server", "create")
		.input(apiCreateServer)
		.mutation(async ({ ctx, input }) => {
			try {
				if (!(await canOwnerCreateMoreServers(ctx.user.ownerId))) {
					throw new TRPCError({
						code: "BAD_REQUEST",
						message: "You cannot create more servers",
					});
				}
				validateServerRoles(resolveServerRoles(input));
				await assertSshKeyInOrganization(
					input.sshKeyId,
					ctx.session.activeOrganizationId,
				);
				const project = await createServerWithSideEffects({
					input,
					organizationId: ctx.session.activeOrganizationId,
					actor: ctx.user,
					ownerId: ctx.user.ownerId,
					sessionId: getPostHogSessionId(ctx.req.headers),
				});
				return project;
			} catch (error) {
				if (error instanceof TRPCError) {
					throw error;
				}
				throw new TRPCError({
					code: "BAD_REQUEST",
					message: "Error creating the server",
					cause: error,
				});
			}
		}),

	generateConnectCommand: withPermission("server", "create")
		.input(apiGenerateConnectCommand)
		.mutation(async ({ ctx, input }) => {
			const onboarding = IS_CLOUD && input.onboarding;
			if (!(await canOwnerCreateMoreServers(ctx.user.ownerId))) {
				throw new TRPCError({
					code: "BAD_REQUEST",
					message: "You cannot create more servers",
				});
			}
			if (onboarding) {
				await updateUser(ctx.user.id, { serverConnectFailure: null });
			}
			const organizationId = ctx.session.activeOrganizationId;
			const keys = await generateSSHKey("ed25519");
			const sshKey = await createSshKey({
				name: input.name,
				description: input.description,
				privateKey: keys.privateKey,
				publicKey: keys.publicKey,
				organizationId,
			});
			await audit(ctx, {
				action: "create",
				resourceType: "sshKey",
				resourceId: sshKey.sshKeyId,
				resourceName: sshKey.name,
			});
			const expiresAt =
				Math.floor(Date.now() / 1000) + CONNECT_TOKEN_TTL_SECONDS;
			const token = createConnectToken(
				{
					sshKeyId: sshKey.sshKeyId,
					userId: ctx.user.id,
					expiresAt,
					serverType: input.serverType,
					enableDockerCleanup: input.enableDockerCleanup,
					onboarding,
				},
				keys.privateKey,
			);
			return { token, sshKeyId: sshKey.sshKeyId, expiresAt };
		}),
	connectStatus: withPermission("server", "create")
		.input(z.object({ sshKeyId: z.string().min(1) }))
		.query(async ({ ctx, input }) => {
			await assertSshKeyInOrganization(
				input.sshKeyId,
				ctx.session.activeOrganizationId,
			);
			const connected = await db.query.server.findFirst({
				where: eq(server.sshKeyId, input.sshKeyId),
				columns: { serverId: true, name: true, ipAddress: true },
			});
			return connected ?? null;
		}),

	connectFailure: withPermission("server", "create").query(async ({ ctx }) => {
		const currentUser = await findUserById(ctx.user.id);
		return currentUser.serverConnectFailure;
	}),

	setupLog: withPermission("server", "read")
		.input(apiFindOneServer)
		.query(async ({ ctx, input }) => {
			const target = await findServerById(input.serverId);
			if (target.organizationId !== ctx.session.activeOrganizationId) {
				throw new TRPCError({
					code: "UNAUTHORIZED",
					message: "You are not authorized to access this server",
				});
			}
			const accessibleIds = await getAccessibleServerIds(ctx.session);
			if (!accessibleIds.has(input.serverId)) {
				throw new TRPCError({
					code: "UNAUTHORIZED",
					message: "You are not authorized to access this server",
				});
			}
			return readServerSetupLog(input.serverId);
		}),

	one: withPermission("server", "read")
		.input(apiFindOneServer)
		.query(async ({ input, ctx }) => {
			const server = await findServerById(input.serverId);
			if (server.organizationId !== ctx.session.activeOrganizationId) {
				throw new TRPCError({
					code: "UNAUTHORIZED",
					message: "You are not authorized to access this server",
				});
			}

			const accessibleIds = await getAccessibleServerIds(ctx.session);
			if (!accessibleIds.has(input.serverId)) {
				throw new TRPCError({
					code: "UNAUTHORIZED",
					message: "You are not authorized to access this server",
				});
			}

			return {
				...redactServerSshKey(server),
				isCloudServer: !!(await findCloudServerByServerId(server.serverId)),
			};
		}),
	storage: withPermission("server", "read")
		.input(
			z.object({
				serverId: z.string().min(1),
				force: z.boolean().optional(),
			}),
		)
		.query(async ({ input, ctx }) => {
			const accessibleIds = await getAccessibleServerIds(ctx.session);
			if (!accessibleIds.has(input.serverId)) {
				throw new TRPCError({
					code: "UNAUTHORIZED",
					message: "You are not authorized to access this server",
				});
			}
			return getServerStorage(input.serverId, { force: input.force });
		}),
	servicesOverview: withPermission("server", "read").query(async ({ ctx }) => {
		const accessibleIds = await getAccessibleServerIds(ctx.session);
		const services = await getServerServices([...accessibleIds]);
		return filterAccessibleServices(ctx, services);
	}),
	cloudVolumes: withPermission("server", "read")
		.input(z.object({ serverId: z.string().min(1) }))
		.query(async ({ input, ctx }) => {
			const accessibleIds = await getAccessibleServerIds(ctx.session);
			if (!accessibleIds.has(input.serverId)) {
				throw new TRPCError({
					code: "UNAUTHORIZED",
					message: "You are not authorized to access this server",
				});
			}
			return getServerCloudVolumes(
				ctx.session.activeOrganizationId,
				input.serverId,
			);
		}),
	getDefaultCommand: withPermission("server", "read")
		.input(apiFindOneServer)
		.query(async ({ input }) => {
			const server = await findServerById(input.serverId);
			return defaultCommand(server.serverRoles);
		}),
	getServices: withPermission("server", "read")
		.input(apiFindOneServer)
		.query(async ({ input, ctx }) => {
			const currentServer = await findServerById(input.serverId);
			if (currentServer.organizationId !== ctx.session.activeOrganizationId) {
				throw new TRPCError({
					code: "UNAUTHORIZED",
					message: "You are not authorized to access this server",
				});
			}

			const accessibleIds = await getAccessibleServerIds(ctx.session);
			if (!accessibleIds.has(input.serverId)) {
				throw new TRPCError({
					code: "UNAUTHORIZED",
					message: "You are not authorized to access this server",
				});
			}

			const services = await getServicesByServerId(input.serverId);

			const isPrivileged =
				ctx.user.role === "owner" || ctx.user.role === "admin";
			if (isPrivileged) {
				return services;
			}

			const { accessedServices } = await findMemberByUserId(
				ctx.user.id,
				ctx.session.activeOrganizationId,
			);
			return services.filter((service) =>
				accessedServices.includes(service.id),
			);
		}),
	all: withPermission("server", "read").query(async ({ ctx }) => {
		const accessibleIds = await getAccessibleServerIds(ctx.session);

		const result = await db
			.select({
				...getTableColumns(server),
				totalSum: sql<number>`cast(count(${applications.applicationId}) + count(${compose.composeId}) + count(${redis.redisId}) + count(${mariadb.mariadbId}) + count(${mongo.mongoId}) + count(${mysql.mysqlId}) + count(${postgres.postgresId}) as integer)`,
				// Spelled out because Drizzle can drop the table qualifiers, which
				// would compare the subquery's own column with itself.
				isBoatBuildMachine: sql<boolean>`exists (select 1 from "boat_build_machine" where "boat_build_machine"."serverId" = "server"."serverId")`,
			})
			.from(server)
			.leftJoin(applications, eq(applications.serverId, server.serverId))
			.leftJoin(compose, eq(compose.serverId, server.serverId))
			.leftJoin(redis, eq(redis.serverId, server.serverId))
			.leftJoin(mariadb, eq(mariadb.serverId, server.serverId))
			.leftJoin(mongo, eq(mongo.serverId, server.serverId))
			.leftJoin(mysql, eq(mysql.serverId, server.serverId))
			.leftJoin(postgres, eq(postgres.serverId, server.serverId))
			.where(eq(server.organizationId, ctx.session.activeOrganizationId))
			.orderBy(desc(server.createdAt))
			.groupBy(server.serverId);

		const cloudServerIds = await findCloudServerIds(
			ctx.session.activeOrganizationId,
		);
		return result
			.filter((s) => accessibleIds.has(s.serverId))
			.map((s) => ({ ...s, isCloudServer: cloudServerIds.has(s.serverId) }));
	}),
	allForPermissions: withPermission("member", "update")
		.use(async ({ ctx, next }) => {
			const licensed = await hasValidLicense(ctx.session.activeOrganizationId);
			if (!licensed) {
				throw new TRPCError({
					code: "FORBIDDEN",
					message: "Valid enterprise license required",
				});
			}
			return next();
		})
		.query(async ({ ctx }) => {
			return await db.query.server.findMany({
				columns: {
					serverId: true,
					name: true,
					ipAddress: true,
					serverRoles: true,
				},
				orderBy: desc(server.createdAt),
				where: eq(server.organizationId, ctx.session.activeOrganizationId),
			});
		}),
	count: protectedProcedure.query(async ({ ctx }) => {
		const servers = await findPlanServersByUserId(ctx.user.id);
		return servers.length;
	}),
	withSSHKey: protectedProcedure.query(({ ctx }) =>
		findServersWithRole(ctx, "deploy"),
	),
	buildServers: protectedProcedure.query(({ ctx }) =>
		findServersWithRole(ctx, "build"),
	),
	workflowServers: protectedProcedure.query(({ ctx }) =>
		IS_CLOUD ? [] : findServersWithRole(ctx, "workflow"),
	),
	setup: withPermission("server", "create")
		.input(apiFindOneServer)
		.mutation(async ({ input, ctx }) => {
			try {
				const server = await findServerById(input.serverId);
				if (server.organizationId !== ctx.session.activeOrganizationId) {
					throw new TRPCError({
						code: "UNAUTHORIZED",
						message: "You are not authorized to setup this server",
					});
				}
				const currentServer = await serverSetup(input.serverId);
				await audit(ctx, {
					action: "update",
					resourceType: "server",
					resourceId: input.serverId,
					resourceName: server.name,
				});
				return currentServer;
			} catch (error) {
				throw error;
			}
		}),
	setupWithLogs: withPermission("server", "create")
		.meta({
			openapi: {
				path: "/deploy/server-with-logs",
				method: "POST",
				override: true,
				enabled: false,
			},
		})
		.input(apiFindOneServer)
		.subscription(async ({ input, ctx }) => {
			try {
				const server = await findServerById(input.serverId);
				if (server.organizationId !== ctx.session.activeOrganizationId) {
					throw new TRPCError({
						code: "UNAUTHORIZED",
						message: "You are not authorized to setup this server",
					});
				}
				return observable<string>((emit) => {
					// The setup keeps running after the client leaves; emitting then throws.
					let closed = false;
					serverSetup(input.serverId, (log) => {
						if (!closed) emit.next(log);
					});
					return () => {
						closed = true;
					};
				});
			} catch (error) {
				throw error;
			}
		}),
	validate: withPermission("server", "read")
		.input(apiFindOneServer)
		.query(async ({ input, ctx }) => {
			try {
				const server = await findServerById(input.serverId);
				if (server.organizationId !== ctx.session.activeOrganizationId) {
					throw new TRPCError({
						code: "UNAUTHORIZED",
						message: "You are not authorized to validate this server",
					});
				}
				const response = await serverValidate(input.serverId);
				return response as unknown as {
					docker: {
						enabled: boolean;
						version: string;
					};
					rclone: {
						enabled: boolean;
						version: string;
					};
					nixpacks: {
						enabled: boolean;
						version: string;
					};
					buildpacks: {
						enabled: boolean;
						version: string;
					};
					railpack: {
						enabled: boolean;
						version: string;
					};
					act: {
						enabled: boolean;
						version: string;
					};
					traefik: {
						enabled: boolean;
						version: string;
					};
					isDokployNetworkInstalled: boolean;
					isSwarmInstalled: boolean;
					isMainDirectoryInstalled: boolean;
					privilegeMode: string;
					dockerGroupMember: boolean;
				};
			} catch (error) {
				throw new TRPCError({
					code: "BAD_REQUEST",
					message: error instanceof Error ? error?.message : `Error: ${error}`,
					cause: error as Error,
				});
			}
		}),

	security: withPermission("server", "read")
		.input(apiFindOneServer)
		.query(async ({ input, ctx }) => {
			try {
				const server = await findServerById(input.serverId);
				if (server.organizationId !== ctx.session.activeOrganizationId) {
					throw new TRPCError({
						code: "UNAUTHORIZED",
						message: "You are not authorized to validate this server",
					});
				}
				const response = await serverAudit(input.serverId);
				return response as unknown as {
					ufw: {
						installed: boolean;
						active: boolean;
						defaultIncoming: string;
					};
					ssh: {
						enabled: boolean;
						keyAuth: boolean;
						permitRootLogin: string;
						passwordAuth: string;
						usePam: string;
					};
					nonRootUser: {
						hasValidSudoUser: boolean;
					};
					unattendedUpgrades: {
						installed: boolean;
						active: boolean;
						updateEnabled: number;
						upgradeEnabled: number;
					};
					fail2ban: {
						installed: boolean;
						enabled: boolean;
						active: boolean;
						sshEnabled: string;
						sshMode: string;
					};
				};
			} catch (error) {
				throw new TRPCError({
					code: "BAD_REQUEST",
					message: error instanceof Error ? error?.message : `Error: ${error}`,
					cause: error as Error,
				});
			}
		}),
	setupMonitoring: withPermission("server", "create")
		.input(apiUpdateServerMonitoring)
		.mutation(async ({ input, ctx }) => {
			try {
				const server = await findServerById(input.serverId);
				if (server.organizationId !== ctx.session.activeOrganizationId) {
					throw new TRPCError({
						code: "UNAUTHORIZED",
						message: "You are not authorized to setup this server",
					});
				}

				await updateServerById(input.serverId, {
					metricsConfig: {
						server: {
							type: "Remote",
							refreshRate: input.metricsConfig.server.refreshRate,
							retentionDays: input.metricsConfig.server.retentionDays,
							port: input.metricsConfig.server.port,
							token: input.metricsConfig.server.token,
							urlCallback: input.metricsConfig.server.urlCallback,
							cronJob: input.metricsConfig.server.cronJob,
							thresholds: {
								cpu: input.metricsConfig.server.thresholds.cpu,
								memory: input.metricsConfig.server.thresholds.memory,
							},
						},
						containers: {
							refreshRate: input.metricsConfig.containers.refreshRate,
							services: {
								include: input.metricsConfig.containers.services.include || [],
								exclude: input.metricsConfig.containers.services.exclude || [],
							},
						},
					},
				});
				const currentServer = await setupMonitoring(input.serverId);
				await audit(ctx, {
					action: "update",
					resourceType: "server",
					resourceId: input.serverId,
					resourceName: server.name,
				});
				return currentServer;
			} catch (error) {
				throw error;
			}
		}),
	remove: withPermission("server", "delete")
		.use(requireSensitiveVerification)
		.input(apiRemoveServer)
		.mutation(async ({ input, ctx }) => {
			try {
				const currentServer = await findServerById(input.serverId);
				if (currentServer.organizationId !== ctx.session.activeOrganizationId) {
					throw new TRPCError({
						code: "UNAUTHORIZED",
						message: "You are not authorized to delete this server",
					});
				}

				if (await findCloudServerByServerId(input.serverId)) {
					throw new TRPCError({
						code: "BAD_REQUEST",
						message:
							"This server is a Cloud Server. Terminate it from Billing → Cloud Servers.",
					});
				}

				const activeServers = await haveActiveServices(input.serverId);

				if (activeServers) {
					throw new TRPCError({
						code: "BAD_REQUEST",
						message: "Server has active services, please delete them first",
					});
				}
				const vectorAgentRemovalWarning =
					await removeServerVectorAgent(currentServer);
				await audit(ctx, {
					action: "delete",
					resourceType: "server",
					resourceId: currentServer.serverId,
					resourceName: currentServer.name,
					...(vectorAgentRemovalWarning
						? { metadata: { vectorAgentRemovalWarning } }
						: {}),
				});
				await removeDeploymentsByServerId(currentServer);
				await deleteServer(input.serverId);
				forgetServerStorage(input.serverId);

				if (IS_CLOUD) {
					const admin = await findUserById(ctx.user.ownerId);

					await updateServersBasedOnQuantity(admin.id, admin.serversQuantity);
				}

				return {
					...redactServerSshKey(currentServer),
					vectorAgentRemovalWarning,
				};
			} catch (error) {
				throw error;
			}
		}),
	update: withPermission("server", "create")
		.input(apiUpdateServer)
		.mutation(async ({ input, ctx }) => {
			try {
				const server = await findServerById(input.serverId);
				if (server.organizationId !== ctx.session.activeOrganizationId) {
					throw new TRPCError({
						code: "UNAUTHORIZED",
						message: "You are not authorized to update this server",
					});
				}

				if (server.serverStatus === "inactive") {
					throw new TRPCError({
						code: "NOT_FOUND",
						message: "Server is inactive",
					});
				}
				const { serverRoles, serverType, ...rest } = input;
				const roles = validateServerRoles(
					resolveServerRoles({ serverRoles, serverType }),
				);
				if (roles) {
					const removed = server.serverRoles.filter(
						(role) => !roles.includes(role),
					);
					if (removed.length > 0) {
						const blockers = describeRoleRemovalBlockers(
							removed,
							await getServerRoleUsage(input.serverId),
						);
						if (blockers.length > 0) {
							throw new TRPCError({
								code: "BAD_REQUEST",
								message: blockers.join(" "),
							});
						}
					}
				}

				// Connection settings belong to the droplet; changing them would orphan the server the customer pays for.
				if (
					(await findCloudServerByServerId(input.serverId)) &&
					(input.ipAddress !== server.ipAddress ||
						input.port !== server.port ||
						input.username !== server.username ||
						input.sshKeyId !== server.sshKeyId)
				) {
					throw new TRPCError({
						code: "BAD_REQUEST",
						message:
							"The IP, port, username and SSH key of a Cloud Server can't be changed.",
					});
				}

				await assertSshKeyInOrganization(
					input.sshKeyId,
					ctx.session.activeOrganizationId,
				);

				const currentServer = await updateServerById(input.serverId, {
					...rest,
					...(roles && {
						serverRoles: roles,
						serverType: legacyServerType(roles),
					}),
				});
				// The host or SSH key may have changed, so the cached reading could be for another machine.
				forgetServerStorage(input.serverId);

				await applyDockerCleanupSchedule(
					input.serverId,
					ctx.session.activeOrganizationId,
					input.enableDockerCleanup,
				);

				await audit(ctx, {
					action: "update",
					resourceType: "server",
					resourceId: input.serverId,
					resourceName: server.name,
				});
				return currentServer;
			} catch (error) {
				throw error;
			}
		}),
	updateBuildsConcurrency: withPermission("server", "create")
		.input(apiUpdateServerBuildsConcurrency)
		.mutation(async ({ input, ctx }) => {
			const currentServer = await findServerById(input.serverId);
			if (currentServer.organizationId !== ctx.session.activeOrganizationId) {
				throw new TRPCError({
					code: "UNAUTHORIZED",
					message: "You are not authorized to update this server",
				});
			}
			return await updateServerById(input.serverId, {
				buildsConcurrency: input.buildsConcurrency,
			});
		}),
	publicIp: protectedProcedure.query(async () => {
		if (IS_CLOUD) {
			return "";
		}
		const ip = await getPublicIpWithFallback();
		return ip;
	}),
	getServerTime: protectedProcedure.query(() => {
		if (IS_CLOUD) {
			return null;
		}
		return {
			time: new Date(),
			timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
		};
	}),
	getServerMetrics: withPermission("monitoring", "read")
		.input(
			z.object({
				url: z.string(),
				token: z.string(),
				dataPoints: z.string(),
			}),
		)
		.query(async ({ input, ctx }) => {
			try {
				const origin = await getMetricsOrigin(ctx.session, input.url);
				const url = new URL(`${origin}/metrics`);
				url.searchParams.append("limit", input.dataPoints);
				const response = await providerFetch(url.toString(), {
					headers: {
						Authorization: `Bearer ${input.token}`,
					},
				});
				if (!response.ok) {
					throw new Error(
						`Error ${response.status}: ${response.statusText}. Ensure the container is running and this service is included in the monitoring configuration.`,
					);
				}

				const data = await response.json();
				if (!Array.isArray(data) || data.length === 0) {
					throw new Error(
						[
							"No monitoring data available. This could be because:",
							"",
							"1. You don't have setup the monitoring service, you can do in web server section.",
							"2. If you already have setup the monitoring service, wait a few minutes and refresh the page.",
						].join("\n"),
					);
				}
				return data as {
					cpu: string;
					cpuModel: string;
					cpuCores: number;
					cpuPhysicalCores: number;
					cpuSpeed: number;
					os: string;
					distro: string;
					kernel: string;
					arch: string;
					memUsed: string;
					memUsedGB: string;
					memTotal: string;
					uptime: number;
					diskUsed: string;
					totalDisk: string;
					networkIn: string;
					networkOut: string;
					timestamp: string;
				}[];
			} catch (error) {
				throw error;
			}
		}),
});
