import { createFileRoute, redirect } from "@tanstack/react-router";
import { ShowCloudProviders } from "~/components/dashboard/settings/cloud-providers/show-cloud-providers";
import { pageTitle } from "~/lib/head";

export const Route = createFileRoute("/dashboard/settings/cloud-providers")({
	beforeLoad: async ({ context }) => {
		const user = await context.trpc.user.get.fetch().catch(() => null);
		if ((user?.role ?? "member") === "member") {
			throw redirect({ to: "/" });
		}
	},
	loader: async ({ context }) => {
		await context.trpc.settings.isCloud.prefetch();
	},
	head: ({ matches }) => pageTitle(matches, "Cloud Providers"),
	component: Page,
});

function Page() {
	return <ShowCloudProviders />;
}
