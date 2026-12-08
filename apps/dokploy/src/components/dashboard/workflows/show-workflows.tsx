import { useNavigate, useSearch } from "@tanstack/react-router";
import {
	Bell,
	Cloud,
	FolderGit2,
	History,
	Laptop,
	Workflow,
} from "lucide-react";
import { BoatSections } from "~/components/dashboard/settings/boat/show-boat-settings";
import {
	Card,
	CardContent,
	CardDescription,
	CardHeader,
	CardTitle,
} from "~/components/ui/card";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "~/components/ui/tabs";
import { api } from "~/utils/api";
import { ImportWorkflowRepository } from "./import-workflow-repository";
import { ShowWorkflowNotifications } from "./show-workflow-notifications";
import { ShowWorkflowRepositories } from "./show-workflow-repositories";
import { ShowWorkflowRunners } from "./show-workflow-runners";
import { ShowWorkflowRuns } from "./show-workflow-runs";

const TABS = [
	"runs",
	"repositories",
	"boat",
	"runners",
	"notifications",
] as const;
type Tab = (typeof TABS)[number];

export const ShowWorkflows = () => {
	const navigate = useNavigate();
	const search = useSearch({ strict: false });
	const { data: permissions } = api.user.getPermissions.useQuery();
	const tab: Tab = TABS.includes(search.tab as Tab)
		? (search.tab as Tab)
		: "runs";

	return (
		<Card className="h-full w-full rounded-xl bg-sidebar p-2.5">
			<div className="rounded-xl bg-background shadow-md">
				<CardHeader className="flex flex-row flex-wrap items-start justify-between gap-4">
					<div className="space-y-1.5">
						<CardTitle className="flex flex-row gap-2 text-xl">
							<Workflow className="size-6 self-center text-muted-foreground" />
							Workflows
						</CardTitle>
						<CardDescription>
							Run GitHub Actions workflows from your repositories on Boat or
							your own workflow servers.
						</CardDescription>
					</div>
					{permissions?.workflow.create && <ImportWorkflowRepository />}
				</CardHeader>
				<CardContent className="border-t pt-4">
					<Tabs
						value={tab}
						onValueChange={(value) =>
							navigate({
								to: ".",
								search: (prev) => ({ ...prev, tab: value }),
								replace: true,
							})
						}
					>
						<TabsList>
							<TabsTrigger value="runs">
								<History />
								Recent Runs
							</TabsTrigger>
							<TabsTrigger value="repositories">
								<FolderGit2 />
								Repositories
							</TabsTrigger>
							<TabsTrigger value="boat">
								<Cloud />
								Boat
							</TabsTrigger>
							<TabsTrigger value="runners">
								<Laptop />
								Runners
							</TabsTrigger>
							<TabsTrigger value="notifications">
								<Bell />
								Notifications
							</TabsTrigger>
						</TabsList>
						<TabsContent value="runs" className="pt-2">
							<ShowWorkflowRuns />
						</TabsContent>
						<TabsContent value="repositories" className="pt-2">
							<ShowWorkflowRepositories />
						</TabsContent>
						<TabsContent value="boat" className="pt-2">
							<BoatSections />
						</TabsContent>
						<TabsContent value="runners" className="pt-2">
							<ShowWorkflowRunners />
						</TabsContent>
						<TabsContent value="notifications" className="pt-2">
							<ShowWorkflowNotifications />
						</TabsContent>
					</Tabs>
				</CardContent>
			</div>
		</Card>
	);
};
