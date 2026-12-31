import { getEmailAddress } from "@/lib/email/address";
import { organisationalDomain } from "@/lib/deliverability/org-domain";
import { isSharedMailDomain } from "./domain-utils";
import type { SpamSignal } from "./types";

export type SpamList = { id: string; name: string; url: string; enabled: boolean };
export type SpamListStatus = { updatedAt: string | null; checkedAt: string; entries: number; skipped: number; error: string | null };
/** One switched-on list as it is held in memory. */
export type LoadedSpamList = { id: string; name: string; entries: Set<string> };
export type SpamListMail = { sender: string; text?: string | null; html?: string | null };

/**
 * Lists every installation starts with. Both may be used by a company: CERT Polska allows any purpose, commercial
 * included (https://cert.pl/lista-ostrzezen/), disposable-email-domains is CC0. Check the terms before adding one.
 */
export const DEFAULT_SPAM_LISTS: SpamList[] = [
	{ id: "cert-polska", name: "CERT Polska", url: "https://hole.cert.pl/domains/v2/domains.txt", enabled: true },
	{ id: "disposable-email-domains", name: "Disposable email domains", url: "https://raw.githubusercontent.com/disposable-email-domains/disposable-email-domains/main/disposable_email_blocklist.conf", enabled: true },
];

export const MAX_SPAM_LISTS = 50;
export const MAX_OWN_ENTRIES = 5_000;
/** All switched-on lists together, so that no list can fill the server's memory. */
export const MAX_LIST_ENTRIES = 1_000_000;

/** One list is a hint, two independent ones are enough for Spam. A proven sender you know stays out of it. */
const SCORE = { first: 45, further: 35, trusted: 15 };
const MAX_LINK_HOSTS = 200;
const MAX_SCANNED = 2_000_000;

const DOMAIN = /^(?=.{4,253}$)(?:[a-z0-9_](?:[a-z0-9_-]{0,61}[a-z0-9_])?\.)+(?:[a-z]{2,63}|xn--[a-z0-9-]{1,59})$/;
const LOCAL_PART = /^[^\s@"<>]{1,64}$/;

/** Everybody uses these, so a list that names one says nothing about a mail that links to it. */
const PLATFORMS = new Set([
	"google.com", "youtube.com", "goo.gl", "forms.gle", "microsoft.com", "office.com", "sharepoint.com", "apple.com", "github.com",
	"dropbox.com", "facebook.com", "instagram.com", "linkedin.com", "x.com", "twitter.com", "t.co", "bit.ly", "tinyurl.com", "t.me",
	"whatsapp.com", "amazon.com", "amazonaws.com", "paypal.com", "wordpress.com", "medium.com", "cloudflare.com", "wikipedia.org", "w3.org",
]);

/** `example.com` or `name@example.com` in lower case, or null. */
export function parseListEntry(value: string): string | null {
	const entry = value.trim().toLowerCase().replace(/^(?:\*?\.|@)/, "");
	const at = entry.lastIndexOf("@");
	if (!DOMAIN.test(entry.slice(at + 1))) return null;
	return at < 0 || LOCAL_PART.test(entry.slice(0, at)) ? entry : null;
}

/** Reads plain domains or addresses, hosts files and `||domain^` lines; every other line is counted and left out. */
export function parseSpamList(text: string): { entries: Set<string>; skipped: number } {
	const entries = new Set<string>();
	let skipped = 0;
	for (const raw of text.split("\n")) {
		const line = raw.replace(/\s#.*$/, "").trim();
		if (!line || /^[#![;]/.test(line)) continue;
		const value = /^(?:0\.0\.0\.0|127\.0\.0\.1|::1?)\s+(\S+)$/.exec(line)?.[1] ?? /^\|\|([^\^/$*]+)\^$/.exec(line)?.[1] ?? line;
		const entry = parseListEntry(value);
		if (entry) entries.add(entry);
		else skipped += 1;
	}
	return { entries, skipped };
}

/** The own list as typed, one per line. A name millions of people share is refused; one address there is fine. */
export function parseOwnEntries(text: string): { own: string[]; invalid: string[] } {
	const own = new Set<string>();
	const invalid: string[] = [];
	for (const line of text.split("\n").map((value) => value.trim()).filter(Boolean)) {
		const entry = parseListEntry(line);
		if (entry && (entry.includes("@") || (organisationalDomain(entry) && !isSharedMailDomain(entry)))) own.add(entry);
		else invalid.push(line.slice(0, 100));
	}
	return { own: [...own], invalid };
}

/** The host and what is above it, down to the name someone registered: never `github.io`, `co.uk` or `gmail.com`. */
function ownedNames(host: string): string[] {
	const owner = organisationalDomain(host);
	if (!owner || isSharedMailDomain(host)) return [];
	const names: string[] = [];
	for (let name = host; name.length >= owner.length; name = name.slice(name.indexOf(".") + 1)) names.push(name);
	return names;
}

/** Hosts of the web links in a mail, without repeats. */
export function linkHosts(...bodies: Array<string | null | undefined>): string[] {
	const hosts = new Set<string>();
	for (const body of bodies) {
		for (const [, authority] of (body ?? "").slice(0, MAX_SCANNED).matchAll(/\bhttps?:\/\/([^\s/"'<>?#\\)]{4,300})/gi)) {
			if (hosts.size >= MAX_LINK_HOSTS) return [...hosts];
			// The URL parser drops a user name and port and writes international names the way lists do.
			try { hosts.add(new URL(`http://${authority}`).hostname); } catch { /* Not a link. */ }
		}
	}
	return [...hosts];
}

/** What the lists say about a mail. `own` is the admin's own decision; `signals` are hints, one per list. */
export function matchSpamLists(mail: SpamListMail, own: ReadonlySet<string>, lists: LoadedSpamList[], trusted: boolean): { own: string | null; signals: SpamSignal[] } {
	const sender = getEmailAddress(mail.sender).toLowerCase();
	const senderNames = [sender, ...ownedNames(sender.slice(sender.lastIndexOf("@") + 1))];
	const linkNames = linkHosts(mail.html, mail.text).flatMap(ownedNames);
	const find = (entries: ReadonlySet<string>, allowPlatforms: boolean) => {
		const listed = (name: string) => entries.has(name) && (allowPlatforms || name.includes("@") || !PLATFORMS.has(organisationalDomain(name) ?? ""));
		const from = senderNames.find(listed);
		if (from) return `Sender ${from} is on`;
		const link = linkNames.find(listed);
		return link ? `A link to ${link} is on` : null;
	};
	const ownHit = find(own, true);
	if (ownHit) return { own: `${ownHit} your own spam list`, signals: [] };
	const signals: SpamSignal[] = [];
	for (const list of lists) {
		const hit = find(list.entries, false);
		if (!hit) continue;
		const score = trusted ? (signals.length ? 0 : SCORE.trusted) : signals.length ? SCORE.further : SCORE.first;
		signals.push({ id: `spam_list_${list.id}`, score, reason: `${hit} the spam list "${list.name}"` });
	}
	return { own: null, signals };
}
