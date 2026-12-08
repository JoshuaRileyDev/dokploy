import { createFileRoute, Outlet, redirect } from "@tanstack/react-router";

export const Route = createFileRoute("/dashboard/workflows")({
	validateSearch: (search: Record<string, unknown>): { tab?: string } => ({
		tab: typeof search.tab === "string" ? search.tab : undefined,
	}),
	beforeLoad: async ({ context }) => {
		const isCloud = await context.trpc.settings.isCloud.fetch();
		if (isCloud) {
			throw redirect({ to: "/" });
		}
		const permissions = await context.trpc.user.getPermissions
			.fetch()
			.catch(() => null);
		if (!permissions?.workflow.read) {
			throw redirect({ to: "/" });
		}
	},
	component: Outlet,
});
