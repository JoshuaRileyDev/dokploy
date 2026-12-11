import { createFileRoute, redirect } from "@tanstack/react-router";
import { ShowBoatSettings } from "~/components/dashboard/settings/boat/show-boat-settings";
import { pageTitle } from "~/lib/head";

export const Route = createFileRoute("/dashboard/settings/boat")({
	beforeLoad: async ({ context }) => {
		const user = await context.trpc.user.get.fetch().catch(() => null);
		if ((user?.role ?? "member") === "member") {
			throw redirect({ to: "/" });
		}
	},
	loader: async ({ context }) => {
		await context.trpc.settings.isCloud.prefetch();
	},
	head: ({ matches }) => pageTitle(matches, "Boat"),
	component: Page,
});

function Page() {
	return <ShowBoatSettings />;
}
