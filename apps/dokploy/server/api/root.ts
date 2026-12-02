import { createTRPCRouter } from "../api/trpc";
import { adminRouter } from "./routers/admin";
import { aiRouter } from "./routers/ai";
import { applicationRouter } from "./routers/application";
import { backupRouter } from "./routers/backup";
import { bitbucketRouter } from "./routers/bitbucket";
import { boatRouter } from "./routers/boat";
import { certificateRouter } from "./routers/certificate";
import { cloudProviderRouter } from "./routers/cloud-provider";
import { clusterRouter } from "./routers/cluster";
import { composeRouter } from "./routers/compose";
import { deploymentRouter } from "./routers/deployment";
import { destinationRouter } from "./routers/destination";
import { dnsProviderRouter } from "./routers/dns-provider";
import { dockerRouter } from "./routers/docker";
import { dockerDiskUsageRouter } from "./routers/docker-disk-usage";
import { dockerImageRouter } from "./routers/docker-image";
import { dockerVolumeRouter } from "./routers/docker-volume";
import { domainRouter } from "./routers/domain";
import { environmentRouter } from "./routers/environment";
import { gitProviderRouter } from "./routers/git-provider";
import { giteaRouter } from "./routers/gitea";
import { githubRouter } from "./routers/github";
import { gitlabRouter } from "./routers/gitlab";
import { libsqlRouter } from "./routers/libsql";
import { mariadbRouter } from "./routers/mariadb";
import { mongoRouter } from "./routers/mongo";
import { mountRouter } from "./routers/mount";
import { mysqlRouter } from "./routers/mysql";
import { networkRouter } from "./routers/network";
import { notificationRouter } from "./routers/notification";
import { notificationTargetRouter } from "./routers/notification-target";
import { organizationRouter } from "./routers/organization";
import { overviewRouter } from "./routers/overview";
import { ownershipTransferRouter } from "./routers/ownership-transfer";
import { patchRouter } from "./routers/patch";
import { portRouter } from "./routers/port";
import { postgresRouter } from "./routers/postgres";
import { previewDeploymentRouter } from "./routers/preview-deployment";
import { projectRouter } from "./routers/project";
import { projectExportImportRouter } from "./routers/project-export-import";
import { projectFolderRouter } from "./routers/project-folder";
import { auditLogRouter } from "./routers/proprietary/audit-log";
import { cloudServerRouter } from "./routers/proprietary/cloud-server";
import { customRoleRouter } from "./routers/proprietary/custom-role";
import { forwardAuthRouter } from "./routers/proprietary/forward-auth";
import { licenseKeyRouter } from "./routers/proprietary/license-key";
import { scimRouter } from "./routers/proprietary/scim";
import { ssoRouter } from "./routers/proprietary/sso";
import { whitelabelingRouter } from "./routers/proprietary/whitelabeling";
import { redirectsRouter } from "./routers/redirects";
import { redisRouter } from "./routers/redis";
import { registryRouter } from "./routers/registry";
import { rollbackRouter } from "./routers/rollbacks";
import { sandboxRouter } from "./routers/sandbox";
import { scheduleRouter } from "./routers/schedule";
import { securityRouter } from "./routers/security";
import { sensitiveActionRouter } from "./routers/sensitive-action";
import { serverRouter } from "./routers/server";
import { serverCommandRouter } from "./routers/server-command";
import { serverFilesRouter } from "./routers/server-files";
import { serverFolderRouter } from "./routers/server-folder";
import { serverSecurityRouter } from "./routers/server-security";
import { settingsRouter } from "./routers/settings";
import { sshRouter } from "./routers/ssh-key";
import { stripeRouter } from "./routers/stripe";
import { swarmRouter } from "./routers/swarm";
import { tagRouter } from "./routers/tag";
import { telemetryProviderRouter } from "./routers/telemetry-provider";
import { transferRouter } from "./routers/transfer";
import { userRouter } from "./routers/user";
import { vaultProviderRouter } from "./routers/vault-provider";
import { volumeBackupsRouter } from "./routers/volume-backups";
import { workflowRouter } from "./routers/workflow";
/**
 * This is the primary router for your server.
 *
 * All routers added in /api/routers should be manually added here.
 */

export const appRouter = createTRPCRouter({
	admin: adminRouter,
	application: applicationRouter,
	backup: backupRouter,
	bitbucket: bitbucketRouter,
	boat: boatRouter,
	network: networkRouter,
	certificates: certificateRouter,
	cluster: clusterRouter,
	compose: composeRouter,
	deployment: deploymentRouter,
	destination: destinationRouter,
	dnsProvider: dnsProviderRouter,
	cloudProvider: cloudProviderRouter,
	docker: dockerRouter,
	dockerDiskUsage: dockerDiskUsageRouter,
	dockerImage: dockerImageRouter,
	dockerVolume: dockerVolumeRouter,
	domain: domainRouter,
	gitea: giteaRouter,
	gitProvider: gitProviderRouter,
	github: githubRouter,
	gitlab: gitlabRouter,
	libsql: libsqlRouter,
	telemetryProvider: telemetryProviderRouter,
	mariadb: mariadbRouter,
	mongo: mongoRouter,
	mounts: mountRouter,
	mysql: mysqlRouter,
	notification: notificationRouter,
	notificationTarget: notificationTargetRouter,
	port: portRouter,
	postgres: postgresRouter,
	previewDeployment: previewDeploymentRouter,
	project: projectRouter,
	redirects: redirectsRouter,
	redis: redisRouter,
	registry: registryRouter,
	security: securityRouter,
	server: serverRouter,
	serverSecurity: serverSecurityRouter,
	settings: settingsRouter,
	sshKey: sshRouter,
	stripe: stripeRouter,
	swarm: swarmRouter,
	user: userRouter,
	vaultProvider: vaultProviderRouter,
	ai: aiRouter,
	organization: organizationRouter,
	ownershipTransfer: ownershipTransferRouter,
	sensitiveAction: sensitiveActionRouter,
	licenseKey: licenseKeyRouter,
	sso: ssoRouter,
	scim: scimRouter,
	forwardAuth: forwardAuthRouter,
	whitelabeling: whitelabelingRouter,
	customRole: customRoleRouter,
	auditLog: auditLogRouter,
	schedule: scheduleRouter,
	rollback: rollbackRouter,
	volumeBackups: volumeBackupsRouter,
	environment: environmentRouter,
	tag: tagRouter,
	patch: patchRouter,
	overview: overviewRouter,
	transfer: transferRouter,
	workflow: workflowRouter,
	projectFolder: projectFolderRouter,
	serverFolder: serverFolderRouter,
	serverCommand: serverCommandRouter,
	serverFiles: serverFilesRouter,
	sandbox: sandboxRouter,
	projectExportImport: projectExportImportRouter,
	cloudServer: cloudServerRouter,
});

// export type definition of API
export type AppRouter = typeof appRouter;
