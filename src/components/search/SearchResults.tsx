'use client';

import { useSearch } from "@/hooks/queries/useSearch";
import { useRouter, useSearchParams } from "next/navigation";
import Link from "next/link";
import { MagnifyingGlassIcon, TagIcon, UserIcon } from "@heroicons/react/24/outline";
import { Card, CardContent } from "@/components/ui/card";
import { UserAvatar } from "@/components/ui/user-avatar";
import { Badge } from "@/components/ui/badge";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import PostList from "@/components/posts/PostList";
import type { IndexedPage } from "@/lib/agent-search";

interface UserResult {
  id: string;
  name?: string;
  image?: string;
  role?: string;
  team?: string;
  _count: {
    posts: number;
  };
}

interface TagResult {
  id: string;
  name: string;
  _count: {
    posts: number;
  };
}

function WorkResults({ work, searchUrl }: { work: IndexedPage; searchUrl: string }) {
  const { offset, nextOffset } = work.pagination;
  const { fallback } = work.metadata;
  if (!work.results.length && !offset && !fallback) return null;

  return (
    <section className="space-y-3">
      <h2 className="text-xl font-semibold">Work</h2>
      {fallback && (
        <p className="text-sm text-muted-foreground">
          Using keyword search. Semantic search is unavailable
          {fallback.reason && ` (${fallback.reason.replaceAll("_", " ")})`}.
        </p>
      )}
      <ol start={offset + 1} className="list-decimal space-y-3 pl-6">
        {work.results.map(item => (
          <li key={`${item.sourceKind}:${item.sourceId}`}>
            <Link href={item.url} className="break-words font-medium text-primary hover:underline">
              {item.issueKey && `${item.issueKey} · `}{item.title || item.id}
            </Link>
            <div className="flex flex-wrap items-center gap-2 mt-1 text-sm text-muted-foreground">
              <span className="capitalize">{item.sourceKind === "exitNote" ? "Exit note" : item.sourceKind}</span>
              {item.methods.map(method => (
                <Badge key={method} variant="outline" className="capitalize">{method}</Badge>
              ))}
            </div>
          </li>
        ))}
      </ol>
      <div className="flex gap-4 text-sm text-primary">
        {offset > 0 && <Link href={searchUrl}>First work results</Link>}
        {nextOffset !== null && (
          <Link href={`${searchUrl}&offset=${nextOffset}`}>Next work results</Link>
        )}
      </div>
    </section>
  );
}

interface SearchResultsProps {
  workspaceId: string;
  searchQuery: string;
  activeTab: string;
  offset: number;
}

export default function SearchResults({
  workspaceId, searchQuery, activeTab, offset,
}: SearchResultsProps) {
  const router = useRouter();
  const searchParams = useSearchParams();
  const { data, isLoading } = useSearch(searchQuery, activeTab, workspaceId, offset);
  const path = `/${encodeURIComponent(workspaceId)}`;
  const searchUrl = `${path}/search?q=${encodeURIComponent(searchQuery)}`;

  const handleTabChange = (value: string) => {
    const params = new URLSearchParams(searchParams.toString());
    params.set('tab', value);
    params.delete('offset');
    router.push(`${path}/search?${params.toString()}`);
  };

  if (isLoading) {
    return (
      <div className="flex justify-center items-center py-12" role="status">
        <span className="sr-only">Searching…</span>
        <div className="animate-spin rounded-full h-8 w-8 border-b-2 border-primary"></div>
      </div>
    );
  }
  if (!data) return <p role="alert" className="p-6">Search results unavailable.</p>;
  const { query, tab, posts, users, tags, work, totalResults, currentUserId } = data;
  const postsPreview = posts.slice(0, 3);
  const usersPreview = users.slice(0, 4);
  const tagsPreview = tags.slice(0, 12);
  const visibleCount = tab === "all"
    ? postsPreview.length + usersPreview.length + tagsPreview.length + (work?.results.length ?? 0)
    : totalResults;

  return (
    <div className="max-w-4xl mx-auto px-4 py-6 overflow-x-hidden">
      <div className="mb-6">
        <h1 className="text-2xl font-bold">Search Results</h1>
        <p className="text-muted-foreground">
          {visibleCount} results on this page for &quot;{query}&quot;
        </p>
      </div>
      
      <Tabs value={tab} onValueChange={handleTabChange} className="mb-8">
        <TabsList className="bg-card/80 border border-border/40 mb-6">
          <TabsTrigger value="all" className="data-[state=active]:bg-primary data-[state=active]:text-primary-foreground">
            All Results{tab === "all" && ` (${visibleCount})`}
          </TabsTrigger>
          <TabsTrigger value="posts" className="data-[state=active]:bg-primary data-[state=active]:text-primary-foreground">
            Posts{(tab === "all" || tab === "posts") && ` (${posts.length})`}
          </TabsTrigger>
          <TabsTrigger value="people" className="data-[state=active]:bg-primary data-[state=active]:text-primary-foreground">
            People{(tab === "all" || tab === "people") && ` (${users.length})`}
          </TabsTrigger>
          <TabsTrigger value="tags" className="data-[state=active]:bg-primary data-[state=active]:text-primary-foreground">
            Tags{(tab === "all" || tab === "tags") && ` (${tags.length})`}
          </TabsTrigger>
        </TabsList>
        
        <TabsContent value="all" className="space-y-8">
          {work && <WorkResults work={work} searchUrl={searchUrl} />}

          {/* Posts Section */}
          {posts.length > 0 && (
            <div>
              <div className="flex items-center justify-between mb-4">
                <h2 className="text-xl font-semibold flex items-center gap-2">
                  <MagnifyingGlassIcon className="h-5 w-5" />
                  Posts
                </h2>
                {posts.length > postsPreview.length && (
                  <Link 
                    href={`${searchUrl}&tab=posts`}
                    className="text-sm text-primary hover:underline"
                  >
                    See all {posts.length} posts
                  </Link>
                )}
              </div>
              <PostList posts={postsPreview} currentUserId={currentUserId || ""} />
            </div>
          )}
          
          {/* Users Section */}
          {users.length > 0 && (
            <div>
              <div className="flex items-center justify-between mb-4">
                <h2 className="text-xl font-semibold flex items-center gap-2">
                  <UserIcon className="h-5 w-5" />
                  People
                </h2>
                {users.length > usersPreview.length && (
                  <Link 
                    href={`${searchUrl}&tab=people`}
                    className="text-sm text-primary hover:underline"
                  >
                    See all {users.length} people
                  </Link>
                )}
              </div>
              <div className="grid md:grid-cols-2 gap-4">
                {usersPreview.map((user: UserResult) => (
                  <Card key={user.id} className="overflow-hidden hover:shadow-md transition-shadow border-border/40 bg-card/95">
                    <Link href={`${path}/profile/${user.id}`} className="block p-4">
                      <div className="flex items-center gap-3">
                        <UserAvatar user={user} size="lg" className="h-10 w-10 border-2 border-primary/10" />
                        <div>
                          <p className="font-medium">{user.name}</p>
                          <div className="flex flex-wrap gap-2 mt-1">
                            {user.role && (
                              <Badge variant="secondary" className="text-xs px-2 py-0 font-normal">
                                {user.role}
                              </Badge>
                            )}
                            {user.team && (
                              <Badge variant="outline" className="text-xs px-2 py-0 font-normal">
                                {user.team}
                              </Badge>
                            )}
                            <span className="text-xs text-muted-foreground">{user._count.posts} posts</span>
                          </div>
                        </div>
                      </div>
                    </Link>
                  </Card>
                ))}
              </div>
            </div>
          )}
          
          {/* Tags Section */}
          {tags.length > 0 && (
            <div>
              <div className="flex items-center justify-between mb-4">
                <h2 className="text-xl font-semibold flex items-center gap-2">
                  <TagIcon className="h-5 w-5" />
                  Tags
                </h2>
                {tags.length > tagsPreview.length && (
                  <Link 
                    href={`${searchUrl}&tab=tags`}
                    className="text-sm text-primary hover:underline"
                  >
                    See all {tags.length} tags
                  </Link>
                )}
              </div>
              <div className="flex flex-wrap gap-3">
                {tagsPreview.map((tag: TagResult) => (
                  <Link 
                    key={tag.id} 
                    href={`${path}/timeline?tag=${encodeURIComponent(tag.name)}`}
                    className="no-underline"
                  >
                    <Badge variant="outline" className="text-sm px-3 py-1 hover:bg-secondary transition-colors whitespace-nowrap">
                      #{tag.name}
                      <span className="ml-2 bg-muted-foreground/20 rounded-full px-2 py-0.5 text-xs">
                        {tag._count.posts}
                      </span>
                    </Badge>
                  </Link>
                ))}
              </div>
            </div>
          )}
          
          {totalResults === 0 && (
            <Card className="border-border/40 bg-card/95 shadow-md">
              <CardContent className="p-8 text-center text-muted-foreground">
                <p>No results found for &quot;{query}&quot;</p>
                <p className="text-sm mt-1">Try searching for something else or check your spelling</p>
              </CardContent>
            </Card>
          )}
        </TabsContent>
        
        <TabsContent value="posts">
          {posts.length > 0 ? (
            <PostList posts={posts} currentUserId={currentUserId || ""} />
          ) : (
            <Card className="border-border/40 bg-card/95 shadow-md">
              <CardContent className="p-8 text-center text-muted-foreground">
                <p>No posts found for &quot;{query}&quot;</p>
              </CardContent>
            </Card>
          )}
        </TabsContent>
        
        <TabsContent value="people">
          {users.length > 0 ? (
            <div className="grid md:grid-cols-2 gap-4">
              {users.map((user: UserResult) => (
                <Card key={user.id} className="overflow-hidden hover:shadow-md transition-shadow border-border/40 bg-card/95">
                  <Link href={`${path}/profile/${user.id}`} className="block p-4">
                    <div className="flex items-center gap-3">
                      <UserAvatar user={user} size="lg" className="h-10 w-10 border-2 border-primary/10" />
                      <div>
                        <p className="font-medium">{user.name}</p>
                        <div className="flex flex-wrap gap-2 mt-1">
                          {user.role && (
                            <Badge variant="secondary" className="text-xs px-2 py-0 font-normal">
                              {user.role}
                            </Badge>
                          )}
                          {user.team && (
                            <Badge variant="outline" className="text-xs px-2 py-0 font-normal">
                              {user.team}
                            </Badge>
                          )}
                          <span className="text-xs text-muted-foreground">{user._count.posts} posts</span>
                        </div>
                      </div>
                    </div>
                  </Link>
                </Card>
              ))}
            </div>
          ) : (
            <Card className="border-border/40 bg-card/95 shadow-md">
              <CardContent className="p-8 text-center text-muted-foreground">
                <p>No people found for &quot;{query}&quot;</p>
              </CardContent>
            </Card>
          )}
        </TabsContent>
        
        <TabsContent value="tags">
          {tags.length > 0 ? (
            <Card className="border-border/40 bg-card/95 shadow-md">
              <CardContent className="p-6">
                <div className="flex flex-wrap gap-3">
                  {tags.map((tag: TagResult) => (
                    <Link 
                      key={tag.id} 
                      href={`${path}/timeline?tag=${encodeURIComponent(tag.name)}`}
                      className="no-underline"
                    >
                      <Badge variant="outline" className="text-sm px-3 py-1 hover:bg-secondary transition-colors whitespace-nowrap">
                        #{tag.name}
                        <span className="ml-2 bg-muted-foreground/20 rounded-full px-2 py-0.5 text-xs">
                          {tag._count.posts}
                        </span>
                      </Badge>
                    </Link>
                  ))}
                </div>
              </CardContent>
            </Card>
          ) : (
            <Card className="border-border/40 bg-card/95 shadow-md">
              <CardContent className="p-8 text-center text-muted-foreground">
                <p>No tags found for &quot;{query}&quot;</p>
              </CardContent>
            </Card>
          )}
        </TabsContent>
      </Tabs>
    </div>
  );
}
