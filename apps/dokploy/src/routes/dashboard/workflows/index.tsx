import { createFileRoute } from "@tanstack/react-router";
import { ShowWorkflows } from "~/components/dashboard/workflows/show-workflows";
import { pageTitle } from "~/lib/head";

export const Route = createFileRoute("/dashboard/workflows/")({
	head: ({ matches }) => pageTitle(matches, "Workflows"),
	component: ShowWorkflows,
});
