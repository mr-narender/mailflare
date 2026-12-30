import { and, asc, eq } from "drizzle-orm";
import type { AppDatabase } from "@/db";
import { domains, mailboxes, users } from "@/db/schema";

export const PRIMARY_MAILBOX_DELETE_ERROR = "The primary admin's primary mailbox cannot be deleted";

/**
 * The primary admin's primary mailbox: the one they log in with (SLR change), else the first personal mailbox they own. It cannot be deleted, and the
 * protection follows the role when it is transferred. Not to be confused with the mailbox at the login
 * email, which carries the account's name and avatar (`isPrimaryMailbox` in profile/identity-utils).
 */
export async function getProtectedMailboxId(db: AppDatabase): Promise<string | null> {
	const rows = await db
		.select({ id: mailboxes.id, localPart: mailboxes.localPart, hostname: domains.hostname, email: users.email })
		.from(mailboxes)
		.innerJoin(users, eq(mailboxes.userId, users.id))
		.innerJoin(domains, eq(mailboxes.domainId, domains.id))
		.where(and(eq(users.isPrimaryAdmin, true), eq(mailboxes.type, "personal")))
		.orderBy(asc(mailboxes.createdAt), asc(mailboxes.id));
	const login = rows.find((row) => `${row.localPart}@${row.hostname}`.toLowerCase() === row.email.toLowerCase());
	return (login ?? rows[0])?.id ?? null;
}
