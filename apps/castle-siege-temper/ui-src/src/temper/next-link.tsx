// next/link for the copied UI: a plain anchor that navigates with the History API.
import type { AnchorHTMLAttributes, MouseEvent, ReactNode } from "react";
import { navigate, toUiPath } from "./next-navigation";

type Props = Omit<AnchorHTMLAttributes<HTMLAnchorElement>, "href"> & { href: string; children?: ReactNode; prefetch?: boolean };

export default function Link({ href, children, onClick, prefetch: _prefetch, ...rest }: Props) {
  const go = (e: MouseEvent<HTMLAnchorElement>): void => {
    onClick?.(e);
    if (e.defaultPrevented || e.metaKey || e.ctrlKey || e.shiftKey || e.button !== 0) return;
    e.preventDefault();
    navigate(href);
  };
  return <a href={toUiPath(href)} onClick={go} {...rest}>{children}</a>;
}
