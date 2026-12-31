/** SLR change: links to this build's source (the email plugin is AGPL-3.0, section 13) in place of the Upgrade button. */
export function LicenseIndicator() {
	return <a href="/source.txt" target="_blank" rel="noreferrer" className="text-xs text-neutral-600 hover:underline max-sm:w-10 max-sm:shrink-0 max-sm:leading-tight">Source code</a>;
}
