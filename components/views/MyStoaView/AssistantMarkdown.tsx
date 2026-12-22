"use client";

import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import type { AnchorHTMLAttributes } from "react";

/** Renders markdown links so external URLs open in a new tab (carried over
 * from the old chat pane). Raw HTML never renders: react-markdown escapes it
 * unless rehype-raw is added, and it is not here. */
function MarkdownLink({
  href,
  children,
  ...props
}: AnchorHTMLAttributes<HTMLAnchorElement>) {
  const isExternal = typeof href === "string" && /^https?:\/\//i.test(href);
  return (
    <a
      href={href}
      {...(isExternal
        ? { target: "_blank", rel: "noopener noreferrer" }
        : undefined)}
      {...props}
    >
      {children}
    </a>
  );
}

/** Assistant prose (MY-005): rendered as prose, never as state or controls. */
export function AssistantMarkdown({ text }: { text: string }) {
  return (
    <article className="prose prose-sm dark:prose-invert max-w-none">
      <ReactMarkdown
        remarkPlugins={[remarkGfm]}
        components={{ a: MarkdownLink }}
      >
        {text}
      </ReactMarkdown>
    </article>
  );
}
