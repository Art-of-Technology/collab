import Link from "next/link";
import { PageVisibilityControl, type PageManagement } from "./PageVisibilityControl";

interface PageViewerProps {
  id: string;
  title: string;
  author: string;
  version: number;
  issueHref?: string;
  management?: PageManagement;
}

export function PageViewer({ id, title, author, version, issueHref, management }: PageViewerProps) {
  return (
    <section className="flex h-full min-h-0 flex-col bg-collab-900">
      <header className="flex shrink-0 items-center gap-3 border-b border-collab-700 px-3 py-2 text-xs text-collab-400">
        <div className="min-w-0 flex-1">
          <h1 className="truncate text-sm font-medium text-collab-50" title={title}>{title}</h1>
          <div className="flex gap-2">
            <span className="truncate" title={author}>Original creator: {author}</span>
            <span>v{version}</span>
          </div>
        </div>
        {issueHref && <Link className="shrink-0 underline underline-offset-4 hover:text-collab-50" href={issueHref}>Back to issue</Link>}
        {management && <PageVisibilityControl key={id} id={id} {...management} />}
      </header>
      <iframe
        className="min-h-0 w-full flex-1 border-0"
        src={`/api/pages/${encodeURIComponent(id)}/content?version=${version}`}
        sandbox="allow-scripts allow-forms"
        referrerPolicy="no-referrer"
        title={title}
      />
    </section>
  );
}
