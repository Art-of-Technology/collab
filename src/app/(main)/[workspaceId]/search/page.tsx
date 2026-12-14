import SearchResults from "@/components/search/SearchResults";
import { getAuthSession } from "@/lib/auth";
import { redirect } from "next/navigation";

interface SearchPageProps {
  params: Promise<{ workspaceId: string }>;
  searchParams: Promise<{
    q?: string;
    tab?: string;
    offset?: string;
  }>;
}

export default async function SearchPage({ params, searchParams }: SearchPageProps) {
  const session = await getAuthSession();
  if (!session?.user?.id) redirect("/login");

  const { workspaceId } = await params;
  const { q, tab, offset } = await searchParams;
  if (typeof q !== "string" || !q.trim()) redirect("/");
  const activeTab = tab && ["posts", "people", "tags"].includes(tab) ? tab : "all";
  const start = Number(offset);

  // Keep private results out of the router cache. A refresh also remounts the query.
  return (
    <SearchResults
      key={crypto.randomUUID()}
      workspaceId={workspaceId}
      searchQuery={q.trim()}
      activeTab={activeTab}
      offset={activeTab === "all" && Number.isSafeInteger(start) && start > 0 ? start : 0}
    />
  );
}
