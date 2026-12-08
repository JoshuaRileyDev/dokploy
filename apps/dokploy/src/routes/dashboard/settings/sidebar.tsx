import { createFileRoute } from "@tanstack/react-router";
import { SidebarPreferences } from "~/components/dashboard/settings/sidebar/sidebar-preferences";
import { pageTitle } from "~/lib/head";

export const Route = createFileRoute("/dashboard/settings/sidebar")({
	loader: async ({ context }) => {
		await context.trpc.user.get.prefetch();
	},
	head: ({ matches }) => pageTitle(matches, "Sidebar"),
	component: Page,
});

function Page() {
	return (
		<div className="flex flex-col gap-4 w-full">
			<SidebarPreferences />
		</div>
	);
}
