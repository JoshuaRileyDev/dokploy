import { createFileRoute } from "@tanstack/react-router";
import { ShowWorkflowRepository } from "~/components/dashboard/workflows/show-workflow-repository";
import { pageTitle } from "~/lib/head";

export const Route = createFileRoute(
	"/dashboard/workflows/repositories/$workflowRepositoryId",
)({
	head: ({ matches }) => pageTitle(matches, "Workflows"),
	component: Page,
});

function Page() {
	const { workflowRepositoryId } = Route.useParams();
	return <ShowWorkflowRepository workflowRepositoryId={workflowRepositoryId} />;
}
