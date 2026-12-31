import { and, desc, eq, inArray, lt } from "drizzle-orm";
import type { AppDatabase } from "@/db";
import { messages, routingRules } from "@/db/schema";
import { matchesRule } from "@/lib/email/routing";
import { readRuleExtras } from "@/lib/email/rule-extras";
import { applyFolderLabel } from "@/lib/labels/service";

const PAGE = 90;

/** SLR change: runs a saved mailbox rule once over the mail already in the Inbox and the archive. Returns how many matched. */
export async function applyRuleToExisting(db: AppDatabase, ruleId: string): Promise<number> {
	const [rule] = await db.select().from(routingRules).where(eq(routingRules.id, ruleId)).limit(1);
	if (!rule?.mailboxId || rule.action === "forward" || rule.action === "reject") return 0;
	const mailboxId = rule.mailboxId;
	const extras = readRuleExtras(rule.pattern);
	const needsBody = rule.matchField === "content" || !!extras?.conditions.some((condition) => condition.matchField === "content");
	let applied = 0;
	for (let before: string | null = null; ;) {
		const page: Array<{ id: string; threadId: string | null; fromAddr: string; toAddr: string; subject: string | null; snippet: string | null; hasUnsubscribe: boolean; textBody?: string | null; htmlBody?: string | null }> = await db
			.select({
				id: messages.id, threadId: messages.threadId, fromAddr: messages.fromAddr, toAddr: messages.toAddr, subject: messages.subject,
				snippet: messages.snippet, hasUnsubscribe: messages.hasUnsubscribe,
				...(needsBody ? { textBody: messages.textBody, htmlBody: messages.htmlBody } : {}),
			})
			.from(messages)
			.where(and(eq(messages.mailboxId, mailboxId), eq(messages.direction, "inbound"), inArray(messages.status, ["received", "archived"]), before ? lt(messages.id, before) : undefined))
			.orderBy(desc(messages.id))
			.limit(PAGE);
		const matched = page.filter((message) => matchesRule(rule, {
			toAddress: message.toAddr,
			fromAddress: message.fromAddr,
			subject: message.subject,
			content: [message.textBody, message.htmlBody, message.snippet].filter(Boolean).join(" "),
			// shortcut: stored mail keeps no headers, so an unsubscribe link stands for "newsletter"; read the raw mail if that is too wide.
			headers: message.hasUnsubscribe ? { "list-unsubscribe": "<stored>" } : null,
		}));
		if (matched.length) {
			if (rule.folderId) for (const threadKey of new Set(matched.map((message) => message.threadId || message.id))) await applyFolderLabel(db, mailboxId, threadKey, rule.folderId);
			const status = rule.action === "trash" || rule.action === "spam" ? rule.action : rule.folderId ? "archived" : undefined;
			const values = { ...(status && { status }), ...(extras?.star && { starred: true }), ...(extras?.read && { read: true }) };
			if (Object.keys(values).length) await db.update(messages).set(values).where(inArray(messages.id, matched.map((message) => message.id)));
			applied += matched.length;
		}
		if (page.length < PAGE) return applied;
		before = page[page.length - 1].id;
	}
}
