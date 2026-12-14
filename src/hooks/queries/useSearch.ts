'use client';

import { useQuery } from '@tanstack/react-query';
import { useSession } from 'next-auth/react';
import { searchContent } from '@/actions/search';

export function useSearch(query: string, tab: string, workspaceId: string, offset: number) {
  const { data: session, status } = useSession();
  const userId = session?.user?.id;
  const result = useQuery({
    queryKey: ['search', userId, workspaceId, query, tab, offset],
    queryFn: async ({ signal }) => {
      const data = await searchContent(query, tab, workspaceId, offset);
      // Discard a late response after navigation or a session change.
      if (signal.aborted || data?.currentUserId !== userId) return null;
      return data;
    },
    enabled: status === 'authenticated' && !!userId,
    gcTime: 0,
    retry: false,
    refetchOnMount: 'always',
  });

  // A cache hit never proves that the user still has access.
  const pending = status === 'loading' || (!!userId && !result.isFetchedAfterMount);
  return {
    isLoading: pending,
    data: status === 'authenticated' && !pending && result.isSuccess ? result.data : null,
  };
}
