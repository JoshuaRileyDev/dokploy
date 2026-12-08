import { createFileRoute } from "@tanstack/react-router";
import { ShowWorkflowRun } from "~/components/dashboard/workflows/show-workflow-run";
import { pageTitle } from "~/lib/head";

export const Route = createFileRoute(
	"/dashboard/workflows/runs/$workflowRunId",
)({
	head: ({ matches }) => pageTitle(matches, "Workflows"),
	component: Page,
});

function Page() {
	const { workflowRunId } = Route.useParams();
	return <ShowWorkflowRun workflowRunId={workflowRunId} />;
}
