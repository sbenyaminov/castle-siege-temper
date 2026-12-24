// The two pieces of next/navigation the copied UI uses, over the History API. Playground paths
// ("/games/castle-siege/<room>") map onto the gateway's UI path ("/apps/castle-siege/ui/<room>").
export const UI_BASE = "/apps/castle-siege/ui/";

export function toUiPath(href: string): string {
  if (href.startsWith("/games/castle-siege")) return UI_BASE + href.slice("/games/castle-siege".length).replace(/^\/+/, "");
  if (href === "/" || href.startsWith("/games")) return UI_BASE;
  return href;
}

const listeners = new Set<() => void>();
export const currentPath = (): string => window.location.pathname;
export function subscribePath(fn: () => void): () => void {
  listeners.add(fn);
  window.addEventListener("popstate", fn);
  return () => {
    listeners.delete(fn);
    window.removeEventListener("popstate", fn);
  };
}
export function navigate(href: string, replace = false): void {
  const to = toUiPath(href);
  if (replace) window.history.replaceState(null, "", to);
  else window.history.pushState(null, "", to);
  for (const fn of listeners) fn();
}

export function useRouter(): { push: (href: string) => void; replace: (href: string) => void; back: () => void; refresh: () => void } {
  return { push: (h) => navigate(h), replace: (h) => navigate(h, true), back: () => window.history.back(), refresh: () => undefined };
}

export function notFound(): never {
  throw new Error("not found");
}
