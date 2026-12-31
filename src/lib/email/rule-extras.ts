import { z } from "zod";

/**
 * SLR change: more conditions and actions for a mailbox rule. They live as JSON in the rule's `pattern`, which otherwise only
 * repeats `matchValue`: a column of our own would need a migration, and those collide with Mailflare's next ones.
 */
const PREFIX = "slr-extras:";

const conditionSchema = z.object({
	matchField: z.enum(["sender", "recipient", "title", "content", "mail_type"]),
	matchOperator: z.enum(["contains", "exact"]).default("contains"),
	matchValue: z.string().trim().min(1).max(500),
});

export const ruleExtrasSchema = z.object({
	/** True: one matching condition is enough. Otherwise all must match. */
	any: z.boolean().optional(),
	/** Conditions after the rule's first one, which stays in its own columns. */
	conditions: z.array(conditionSchema).max(9).default([]),
	star: z.boolean().optional(),
	read: z.boolean().optional(),
	neverSpam: z.boolean().optional(),
});

export type RuleExtras = z.infer<typeof ruleExtrasSchema>;

export function writeRulePattern(matchValue: string, extras?: RuleExtras): string {
	const used = extras && (extras.conditions.length > 0 || extras.star || extras.read || extras.neverSpam);
	return used ? PREFIX + JSON.stringify(extras) : matchValue;
}

export function readRuleExtras(pattern: string | null): RuleExtras | null {
	if (!pattern?.startsWith(PREFIX)) return null;
	try {
		return ruleExtrasSchema.parse(JSON.parse(pattern.slice(PREFIX.length)));
	} catch {
		return null;
	}
}
