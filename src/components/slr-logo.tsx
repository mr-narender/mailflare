import { clsx } from "clsx";

/** SLR change: our logo stands where Mailflare shows an icon and the app name. */
export function SlrLogo({ className }: { className?: string }) {
	return (
		<>
			<img src="/slr-logo.svg" alt="SLR Software Solutions Inc." className={clsx("w-auto dark:hidden", className)} />
			<img src="/slr-logo-dark.svg" alt="SLR Software Solutions Inc." className={clsx("hidden w-auto dark:block", className)} />
		</>
	);
}
