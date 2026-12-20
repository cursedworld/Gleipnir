import React, { useEffect, useId, useState } from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import rehypeHighlight from "rehype-highlight";
import mermaid from "mermaid";

let mermaidInitialized = false;

function MermaidBlock({ code }: { code: string }) {
  const reactId = useId().replace(/[^a-zA-Z0-9_-]/g, "");
  const [svg, setSvg] = useState<string>("");
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!mermaidInitialized) {
      mermaid.initialize({ startOnLoad: false, theme: "dark", securityLevel: "strict" });
      mermaidInitialized = true;
    }
    let active = true;
    mermaid
      .render(`mmd_${reactId}`, code)
      .then((res) => {
        if (active) {
          setSvg(res.svg);
          setError(null);
        }
      })
      .catch((err) => {
        if (active) setError(err instanceof Error ? err.message : String(err));
      });
    return () => {
      active = false;
    };
  }, [code, reactId]);

  if (error) {
    return (
      <pre className="mermaid-fallback">
        <code>{code}</code>
      </pre>
    );
  }
  return <div className="mermaid-box" dangerouslySetInnerHTML={{ __html: svg }} />;
}

export const MarkdownView: React.FC<{ content: string; enableMermaid?: boolean }> = React.memo(
  ({ content, enableMermaid = true }) => {
    return (
      <div className="markdown-body">
        <ReactMarkdown
          remarkPlugins={[remarkGfm]}
          rehypePlugins={[rehypeHighlight]}
          components={{
            img: ({alt}) => <span>{alt || "[image]"}</span>,
            a: ({href, children}) => <a href={href} onClick={e => {
              e.preventDefault();
              if (href && /^https?:\/\//i.test(href)) void import("@tauri-apps/plugin-opener").then(m => m.openUrl(href));
            }}>{children}</a>,
            code(props) {
              const { className, children, ...rest } = props;
              const match = /language-(\w+)/.exec(className || "");
              if (enableMermaid && match?.[1] === "mermaid") {
                return <MermaidBlock code={String(children).replace(/\n$/, "")} />;
              }
              return (
                <code className={className} {...rest}>
                  {children}
                </code>
              );
            },
          }}
        >
          {content}
        </ReactMarkdown>
      </div>
    );
  },
);
