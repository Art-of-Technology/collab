'use server';

import { getServerSession } from '@/lib/request-session';
import { authOptions } from '@/lib/auth-options';
import { prisma } from '@/lib/prisma';
import { postWorkspaceAccessWhere } from '@/lib/post-access';
import { userSelectFields } from '@/lib/user-utils';
import { searchWork } from '@/lib/agent-search';
import { searchQuerySchema } from '@/lib/agent-search-query';

/**
 * Search for content based on query
 */
export async function searchContent(query: string, tab: string, route: string, offset = 0) {
  const session = await getServerSession(authOptions);
  const userId = session?.user?.id;
  if (!userId || typeof route !== 'string' || !route.trim()) return null;

  const request = searchQuerySchema.parse({ query, limit: 5, offset });
  query = request.query;
  const workspace = await prisma.workspace.findFirst({
    where: postWorkspaceAccessWhere(userId, route),
    select: { id: true, slug: true },
  });
  if (!workspace) return null;
  const workspaceId = workspace.id;

  try {
    // Results containers
    let posts: any[] = [];
    let users: any[] = [];
    let tags: any[] = [];
    
    // Search for posts if needed
    if (tab === 'all' || tab === 'posts') {
      posts = await prisma.post.findMany({
        where: {
          workspaceId: workspaceId,
          OR: [
            { message: { contains: query, mode: 'insensitive' } },
            { tags: { some: { name: { contains: query, mode: 'insensitive' } } } }
          ]
        },
        orderBy: {
          createdAt: "desc",
        },
        include: {
          author: { select: userSelectFields },
          tags: true,
          comments: {
            include: {
              author: { select: userSelectFields },
            },
            orderBy: {
              createdAt: "asc",
            },
          },
          reactions: true,
        },
      });
    }
    
    // Search for users if needed
    if (tab === 'all' || tab === 'people') {
      // Build search conditions for user fields
      const userSearchConditions: any[] = [];
      
      // Name and email can use contains
      if (query.trim()) {
        userSearchConditions.push(
          { name: { contains: query, mode: 'insensitive' as const } },
          { email: { contains: query, mode: 'insensitive' as const } }
        );
        
        // Team can use contains if not null
        userSearchConditions.push({ 
          team: { 
            contains: query, 
            mode: 'insensitive' as const
          } 
        });
        
        // For role enum, we need to check if the query matches any of the enum values
        const roleEnumValues = [
          'SYSTEM_ADMIN', 'DEVELOPER', 'PROJECT_MANAGER', 'HR', 'LEGAL', 
          'FINANCE', 'MARKETING', 'SALES', 'CUSTOMER_SUPPORT', 'QA_TESTER', 
          'DESIGNER', 'CONTENT_CREATOR', 'ANALYST', 'CONSULTANT', 'INTERN', 'GUEST'
        ];
        
        const matchingRoles = roleEnumValues.filter(role => 
          role.toLowerCase().includes(query.toLowerCase())
        );
        
        if (matchingRoles.length > 0) {
          userSearchConditions.push({ role: { in: matchingRoles } });
        }
      }

      users = await prisma.user.findMany({
        where: {
          AND: [
            {
              OR: userSearchConditions
            },
            {
              OR: [
                { ownedWorkspaces: { some: { id: workspaceId } } },
                { workspaceMemberships: { some: { workspaceId, status: true } } }
              ]
            }
          ]
        },
        orderBy: {
          name: 'asc'
        },
        select: {
          id: true,
          name: true,
          image: true,
          role: true,
          team: true,
          _count: {
            select: {
              posts: {
                where: { workspaceId: workspaceId }
              }
            }
          }
        }
      });
    }
    
    // Search for tags if needed
    if (tab === 'all' || tab === 'tags') {
      tags = await prisma.tag.findMany({
        where: {
          name: { contains: query, mode: 'insensitive' },
          posts: {
            some: { workspaceId: workspaceId }
          }
        },
        include: {
          _count: {
            select: {
              posts: {
                where: { workspaceId: workspaceId }
              }
            }
          }
        },
        orderBy: {
          name: 'asc'
        }
      });
    }
    
    const work = tab === 'all'
      ? await searchWork({ kind: 'session', userId, workspaceId }, request, workspace.slug)
      : null;

    return {
      work,
      query, 
      tab, 
      posts, 
      users, 
      tags, 
      totalResults: posts.length + users.length + tags.length + (work?.results.length ?? 0),
      currentUserId: userId,
      workspaceId
    };
  } catch (error) {
    console.error('Search error:', error);
    throw error;
  }
}
