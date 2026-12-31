import type { AppDatabase } from "@/db";

/** SLR change: shared inboxes need no licence. */
export async function isTeamMailboxSharingEnabled(_db: AppDatabase): Promise<boolean> {
	return true;
}
