import { createFileRoute } from "@tanstack/react-router";
import { ShowProjects } from "~/components/dashboard/projects/show";

export const Route = createFileRoute("/dashboard/projects")({
	validateSearch: (
		search: Record<string, unknown>,
	): { q?: string; folder?: string } => ({
		q: search.q === undefined ? undefined : String(search.q),
		folder: typeof search.folder === "string" ? search.folder : undefined,
	}),
	loader: async ({ context }) => {
		await Promise.all([
			context.trpc.settings.isCloud.prefetch(),
			context.trpc.user.get.prefetch(),
		]);
	},
	component: Dashboard,
});

function Dashboard() {
	return <ShowProjects />;
}
