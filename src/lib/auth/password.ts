import bcrypt from "bcryptjs";

/**
 * Accounts that sign in only with passkeys still need a non-null column value:
 * SQLite cannot drop `NOT NULL` without rebuilding a heavily referenced table.
 * The sentinel can never be produced by hashPassword and every verification
 * path rejects it, so it behaves like a missing password.
 */
export const PASSWORDLESS_PASSWORD_HASH = "!passkey-only";

export function hashPassword(password: string): string {
	return bcrypt.hashSync(password, 12);
}

export function hasPasswordHash(hash: string | null | undefined): hash is string {
	return !!hash && hash !== PASSWORDLESS_PASSWORD_HASH && hash.startsWith("$2");
}

export function verifyPassword(password: string, hash: string | null | undefined): boolean {
	if (!hasPasswordHash(hash)) return false;
	return bcrypt.compareSync(password, hash);
}

let decoyHash: Promise<string> | undefined;

/**
 * For sign-in, where anyone can call it: does not block the server while it
 * hashes, and takes as long for an unknown account as for a wrong password.
 */
export async function verifyLoginPassword(password: string, hash: string | null | undefined): Promise<boolean> {
	const usable = hasPasswordHash(hash);
	decoyHash ??= bcrypt.hash(crypto.randomUUID(), 12);
	const matches = await bcrypt.compare(password, usable ? hash : await decoyHash);
	return usable && matches;
}
