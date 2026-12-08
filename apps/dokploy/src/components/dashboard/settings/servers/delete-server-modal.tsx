import { Loader2 } from "lucide-react";
import { useState } from "react";
import { toast } from "sonner";
import { AlertBlock } from "~/components/shared/alert-block";
import { Button } from "~/components/ui/button";
import { Checkbox } from "~/components/ui/checkbox";
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
	DialogTrigger,
} from "~/components/ui/dialog";
import { Label } from "~/components/ui/label";
import { api } from "~/utils/api";
import { ServerServicesList, useServerServices } from "./server-services-list";

interface Props {
	serverId: string;
	serverName: string;
	children: React.ReactNode;
}

export const DeleteServerModal = ({
	serverId,
	serverName,
	children,
}: Props) => {
	const [open, setOpen] = useState(false);
	const utils = api.useUtils();

	const { services, isLoading, deletingId, deleteService } = useServerServices(
		serverId,
		open,
	);
	const { mutateAsync: deleteServer, isPending: isDeletingServer } =
		api.server.remove.useMutation();
	const { data: provisioning, isLoading: isLoadingProvisioning } =
		api.cloudProvider.provisioningForServer.useQuery(
			{ serverId },
			{ enabled: open },
		);
	const { mutateAsync: destroyCloudServer, isPending: isDestroying } =
		api.cloudProvider.destroyServer.useMutation();
	const [deleteOnProvider, setDeleteOnProvider] = useState(true);
	const canDeleteOnProvider =
		!!provisioning?.providerServerId &&
		!provisioning.providerServerDeletedAt &&
		!!provisioning.cloudProviderAccountId;

	const canDelete = (services?.length ?? 0) === 0;
	const cancels = provisioning?.providerRemoval === "cancel";

	const handleDeleteServer = async () => {
		try {
			const result = await deleteServer({ serverId });
			toast.success(`Server ${serverName} deleted successfully`);
			if (canDeleteOnProvider && deleteOnProvider && provisioning) {
				await destroyCloudServer({
					serverProvisioningId: provisioning.serverProvisioningId,
				})
					.then(() =>
						toast.success(
							`${cancels ? "Cancelled" : "Deleted"} ${serverName} on ${provisioning.providerLabel}`,
						),
					)
					.catch((error) =>
						toast.error(
							`Could not ${cancels ? "cancel" : "delete"} the server on ${provisioning.providerLabel}`,
							{
								description: `${error.message} ${cancels ? "Cancel" : "Delete"} it from the ${provisioning.providerLabel} console to stop billing.`,
							},
						),
					);
			}
			if (result?.vectorAgentRemovalWarning) {
				toast.error(
					`Couldn't reach this host to remove the Vector logs and metrics agent; if it was deployed it may still be running: ${result.vectorAgentRemovalWarning}`,
				);
			}
			setOpen(false);
			utils.server.all.invalidate();
		} catch (error: any) {
			toast.error(error.message);
		}
	};

	return (
		<Dialog open={open} onOpenChange={setOpen}>
			<DialogTrigger asChild>{children}</DialogTrigger>
			<DialogContent
				className="max-w-lg"
				onCloseAutoFocus={(e) => e.preventDefault()}
			>
				<DialogHeader>
					<DialogTitle>Delete Server</DialogTitle>
					<DialogDescription>
						This will permanently delete "{serverName}" and all associated data.
					</DialogDescription>
				</DialogHeader>

				{isLoading ? (
					<div className="flex justify-center py-6">
						<Loader2 className="size-5 animate-spin text-muted-foreground" />
					</div>
				) : canDelete ? (
					<AlertBlock type="info">
						No services are associated with this server. You can delete it
						safely.
					</AlertBlock>
				) : (
					<div className="flex flex-col gap-3">
						<AlertBlock type="warning">
							This server has {services?.length} service
							{services?.length === 1 ? "" : "s"} associated. Delete them before
							removing the server.
						</AlertBlock>
						<ServerServicesList
							services={services ?? []}
							deletingId={deletingId}
							onDelete={deleteService}
						/>
					</div>
				)}

				{canDeleteOnProvider && (
					<div className="flex items-start gap-3 rounded-lg border p-3">
						<Checkbox
							id={`delete-on-provider-${serverId}`}
							checked={deleteOnProvider}
							onCheckedChange={(checked) =>
								setDeleteOnProvider(checked === true)
							}
							className="mt-0.5"
						/>
						<div className="flex flex-col gap-1">
							<Label htmlFor={`delete-on-provider-${serverId}`}>
								Also {cancels ? "cancel" : "delete"} the server on{" "}
								{provisioning?.providerLabel}
							</Label>
							<span className="text-xs text-muted-foreground">
								{cancels
									? `Cancels the ${provisioning?.config.serverType} server in ${provisioning?.config.location} on the ${provisioning?.account?.name} account. It keeps running, and billing, until the end of its current term.`
									: `Removes the ${provisioning?.config.serverType} server in ${provisioning?.config.location} from the ${provisioning?.account?.name} account so it stops billing. Its disk is erased.`}
							</span>
						</div>
					</div>
				)}

				<DialogFooter>
					<Button variant="outline" onClick={() => setOpen(false)}>
						Cancel
					</Button>
					<Button
						variant="destructive"
						// Deleting before the lookup returns would skip the provider VM,
						// and once the server row is gone the modal can't find it again.
						disabled={
							!canDelete ||
							isLoadingProvisioning ||
							isDeletingServer ||
							isDestroying
						}
						onClick={handleDeleteServer}
					>
						Delete Server
					</Button>
				</DialogFooter>
			</DialogContent>
		</Dialog>
	);
};
