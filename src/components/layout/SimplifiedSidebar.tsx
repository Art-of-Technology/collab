"use client";

import Link from "next/link";
import Image from "next/image";
import { useState, useMemo } from "react";
import { useRouter } from "next/navigation";
import {
  Home,
  Bot,
  Eye,
  Plus,
  FileText,
  Settings,
  LogOut,
  Star,
  Sparkles,
  Lightbulb,
  BookOpen,
  Grid3X3,
  MessageSquare,
  FolderKanban,
  ChevronDown,
} from "lucide-react";
import { signOutCurrentSession } from "@/lib/sign-out";
import { Input } from "@/components/ui/input";
import { Button } from "@/components/ui/button";
import { ScrollArea } from "@/components/ui/scroll-area";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { UserAvatar } from "@/components/ui/user-avatar";
import { useCurrentUser } from "@/hooks/queries/useUser";
import { useWorkspace } from "@/context/WorkspaceContext";
import { useProjects } from "@/hooks/queries/useProjects";
import { useViews } from "@/hooks/queries/useViews";
import { useInstalledApps } from "@/hooks/queries/useInstalledApps";
import { useSeatsWaiting } from "@/hooks/queries/useSeatsWaiting";
import { useAIWidget, useAIAgents } from "@/hooks/useAI";
import { cn } from "@/lib/utils";
import { useToast } from "@/hooks/use-toast";
import WorkspaceSelector from "@/components/workspace/WorkspaceSelector";
import CreateViewModal from "@/components/modals/CreateViewModal";
import CreateProjectModal from "@/components/modals/CreateProjectModal";
import NotificationPopover from "@/components/layout/sidebar/NotificationPopover";


interface SimplifiedSidebarProps {
  pathname?: string;
  isCollapsed?: boolean;
  onNavigate?: () => void;
}

export default function SimplifiedSidebar({
  pathname = "",
  isCollapsed = false,
  onNavigate,
}: SimplifiedSidebarProps) {
  const router = useRouter();
  const { toast } = useToast();
  const { currentWorkspace } = useWorkspace();
  const { data: userData } = useCurrentUser();
  const { focusInput } = useAIWidget();
  const { currentAgent } = useAIAgents();
  const workspaceBase = currentWorkspace ? `/${currentWorkspace.slug || currentWorkspace.id}` : "";

  const { data: projects = [], isPending: projectsLoading, isError: projectsError } = useProjects({
    workspaceId: currentWorkspace?.id,
    includeStats: true,
  });

  const { data: views = [] } = useViews({
    workspaceId: currentWorkspace?.id,
    includeStats: true,
  });

  const { data: allInstalledApps = [] } = useInstalledApps(currentWorkspace?.id);
  // Sign-in and token registrations are installed too, but have no page to open.
  const installedApps = allInstalledApps.filter(installation => installation.app.hasPage);

  const [showCreateViewModal, setShowCreateViewModal] = useState(false);
  const [showCreateProjectModal, setShowCreateProjectModal] = useState(false);

  const { data: seatsWaiting = 0 } = useSeatsWaiting(currentWorkspace?.id);
  const [agentsExpanded, setAgentsExpanded] = useState(true);
  const [projectsExpanded, setProjectsExpanded] = useState(true);
  const [projectSearch, setProjectSearch] = useState("");
  const recentProjects = useMemo(() => {
    const query = projectSearch.trim().toLocaleLowerCase();
    return projects
      .filter(project => !project.isArchived &&
        `${project.name} ${project.issuePrefix || ""}`.toLocaleLowerCase().includes(query))
      .sort((a, b) => new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime())
      .slice(0, 5);
  }, [projects, projectSearch]);

  const starredViews = useMemo(() => {
    return views.filter((v: any) => v.isFavorite).slice(0, 6);
  }, [views]);

  const handleSignOut = async () => {
    try {
      if (!await signOutCurrentSession()) return;
      onNavigate?.();
      toast({ title: "Signed out", description: "You have been signed out" });
      router.push("/");
    } catch {
      toast({ title: "Sign out failed", description: "Please try again.", variant: "destructive" });
    }
  };

  const agentColor = currentAgent?.color || '#2563eb';

  // The Agents page and its tabs; the old handoff inbox at /agent-inbox is one of them.
  const [, , section, subsection] = pathname.split("/");
  const agents = { name: "Agents", href: `${workspaceBase}/agents`, icon: Bot, current: section === "agents" || section === "agent-inbox", badge: seatsWaiting };
  const agentsNav = [
    { name: "Seats", href: agents.href, current: section === "agents" && !subsection, badge: 0 },
    { name: "Seat inbox", href: `${agents.href}/inbox`, current: section === "agents" && subsection === "inbox", badge: seatsWaiting },
    { name: "Floor", href: `${agents.href}/floor`, current: section === "agents" && subsection === "floor", badge: 0 },
  ];
  const badge = (count: number) => count > 0 && (
    <span className="h-5 min-w-[20px] px-1 flex items-center justify-center text-[10px] font-semibold rounded-full bg-violet-500 text-white">
      {count > 9 ? "9+" : count}
    </span>
  );

  const mainNav = [
    { name: "Home", href: `${workspaceBase}/dashboard`, icon: Home, current: section === "dashboard", badge: 0 },
    { name: "Timeline", href: `${workspaceBase}/timeline`, icon: MessageSquare, current: section === "timeline", badge: 0 },
    // Context is the folder tree, the Notes and the files; a Note opens inside it.
    { name: "Context", href: `${workspaceBase}/context`, icon: FileText, current: section === "context", badge: 0 },
    { name: "Feature Requests", href: `${workspaceBase}/features`, icon: Lightbulb, current: section === "features", badge: 0 },
    // The public documentation. It has its own layout, so it is never the current page of this menu.
    { name: "Docs", href: "/docs", icon: BookOpen, current: false, badge: 0 },
  ];

  // ── Collapsed State ──
  if (isCollapsed) {
    return (
      <div className="flex flex-col h-full py-3">
        {/* Logo */}
        <div className="px-2 mb-4 flex justify-center">
          <Link onClick={onNavigate} href={`${workspaceBase}/dashboard`}>
            <div className="p-2 rounded-lg hover:bg-collab-800 transition-colors">
              <Image unoptimized src="/logo-icon.svg" width={24} height={24} alt="Collab" />
            </div>
          </Link>
        </div>

        {/* Main Nav Icons */}
        <div className="px-2 space-y-1">
          {[agents, ...mainNav].map((item) => (
            <Link onClick={onNavigate}
              key={item.name}
              href={item.href}
              className={cn(
                "flex items-center justify-center h-9 w-full rounded-lg transition-all duration-150 relative",
                item.current
                  ? "bg-collab-800 text-white"
                  : "text-collab-500 hover:text-white hover:bg-collab-800"
              )}
              title={item.name}
            >
              <item.icon className="h-[18px] w-[18px]" />
              {item.badge > 0 && (
                <span className="absolute -top-0.5 -right-0.5 h-3.5 w-3.5 flex items-center justify-center text-[8px] font-bold rounded-full bg-violet-500 text-white">
                  {item.badge > 9 ? "9+" : item.badge}
                </span>
              )}
            </Link>
          ))}
        </div>

        <div className="flex-1" />

        {/* AI Button */}
        <div className="px-2 mb-2 flex justify-center">
          <button
            onClick={focusInput}
            className="flex items-center justify-center h-9 w-9 rounded-lg bg-collab-950 border border-collab-700 hover:bg-collab-800 transition-all duration-150"
            title={currentAgent ? `Ask ${currentAgent.name}` : "AI Assistant"}
          >
            {currentAgent ? (
              <div
                className="w-5 h-5 rounded-full flex items-center justify-center text-[9px] font-bold text-white"
                style={{ backgroundColor: agentColor }}
              >
                {currentAgent.name[0]}
              </div>
            ) : (
              <Sparkles className="h-4 w-4 text-blue-500" />
            )}
          </button>
        </div>

        {/* User Avatar */}
        <div className="px-2 flex justify-center">
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <button className="p-1 rounded-lg hover:bg-collab-800 transition-colors">
                <UserAvatar user={userData} size="lg" className="ring-1 ring-collab-700" />
              </button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="w-48 bg-collab-900 border-collab-700">
              <DropdownMenuItem
                onClick={() => {
                  if (currentWorkspace) {
                    onNavigate?.();
                    router.push(`${workspaceBase}/profile`);
                  }
                }}
                disabled={!currentWorkspace}
                className="text-collab-400 hover:text-white focus:bg-collab-800"
              >
                <Settings className="mr-2 h-4 w-4" /> Settings
              </DropdownMenuItem>
              <DropdownMenuSeparator className="bg-collab-700" />
              <DropdownMenuItem
                onClick={handleSignOut}
                className="text-red-400 hover:text-red-300 focus:bg-red-500/10"
              >
                <LogOut className="mr-2 h-4 w-4" /> Sign out
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
      </div>
    );
  }

  // ── Expanded State ──
  return (
    <div className="flex flex-col h-full">
      {/* Header */}
      <div className="flex items-center justify-between pt-3.5 px-2">
        <Link onClick={onNavigate} href={`${workspaceBase}/dashboard`} className="flex items-center">
          <Image unoptimized src="/logo-text.svg" width={100} height={28} alt="Collab" />
        </Link>
        <div className="flex items-center gap-1">
          <NotificationPopover />
        </div>
      </div>

      {/* Content */}
      <div className="flex-1 flex flex-col gap-4 px-2 py-4 overflow-y-auto">

        {/* Workspace Selector */}
        <WorkspaceSelector />

        {/* Main Navigation */}
        <nav className="space-y-0.5">
          {/* Agents: opens and closes the way Projects does */}
          <div>
            <div className="flex items-center rounded-lg text-collab-400 hover:bg-collab-800">
              <Link onClick={onNavigate}
                href={agents.href}
                className={cn("flex min-w-0 flex-1 items-center gap-4 rounded-lg px-2 py-2 text-sm font-medium hover:text-white",
                  agents.current && "bg-collab-800 text-white")}
              >
                <Bot className="h-4 w-4" />
                <span className="flex-1">Agents</span>
                {!agentsExpanded && badge(seatsWaiting)}
              </Link>
              <Button variant="ghost" size="icon" className="h-7 w-7" aria-label="Toggle agents menu"
                aria-expanded={agentsExpanded} aria-controls="sidebar-agents"
                onClick={() => setAgentsExpanded(!agentsExpanded)}>
                <ChevronDown className={cn("h-4 w-4 transition-transform", !agentsExpanded && "-rotate-90")} />
              </Button>
            </div>
            {agentsExpanded && (
              <div id="sidebar-agents" className="mt-1 ml-6 space-y-1 border-l border-collab-700 pl-3">
                {agentsNav.map(item => (
                  <Link onClick={onNavigate} key={item.name} href={item.href} aria-current={item.current ? "page" : undefined}
                    className={cn("flex items-center gap-2.5 rounded-lg px-2 py-1.5 text-sm transition-colors",
                      item.current ? "text-white bg-collab-800" : "text-collab-400 hover:text-white hover:bg-collab-900")}>
                    <span className="flex-1 truncate">{item.name}</span>
                    {badge(item.badge)}
                  </Link>
                ))}
              </div>
            )}
          </div>
          {mainNav.map((item) => (
            <Link onClick={onNavigate}
              key={item.name}
              href={item.href}
              className={cn(
                "flex items-center gap-4 rounded-lg px-2 py-2 text-sm font-medium transition-all duration-150",
                item.current
                  ? "bg-collab-800 text-white"
                  : "text-collab-400 hover:text-white hover:bg-collab-800"
              )}
            >
              <item.icon className={cn("h-4 w-4", item.current ? "text-white" : "text-collab-500")} />
              <span className="flex-1">{item.name}</span>
              {badge(item.badge)}
            </Link>
          ))}
        </nav>

        {/* Projects Section */}
        <div>
          <div className="flex items-center rounded-lg text-collab-400 hover:bg-collab-800">
            <Link onClick={onNavigate}
              href={`${workspaceBase}/projects`}
              className={cn("flex min-w-0 flex-1 items-center gap-4 rounded-lg px-2 py-2 text-sm font-medium hover:text-white",
                section === "projects" && "bg-collab-800 text-white")}
            >
              <FolderKanban className="h-4 w-4" />
              <span>Projects</span>
            </Link>
            <Button variant="ghost" size="icon" className="h-7 w-7" aria-label="Create project"
              onClick={() => setShowCreateProjectModal(true)}>
              <Plus className="h-3.5 w-3.5" />
            </Button>
            <Button variant="ghost" size="icon" className="h-7 w-7" aria-label="Toggle recent projects"
              aria-expanded={projectsExpanded} aria-controls="sidebar-recent-projects"
              onClick={() => setProjectsExpanded(!projectsExpanded)}>
              <ChevronDown className={cn("h-4 w-4 transition-transform", !projectsExpanded && "-rotate-90")} />
            </Button>
          </div>
          {projectsExpanded && (
            <div id="sidebar-recent-projects" className="mt-1 ml-6 space-y-1 border-l border-collab-700 pl-3">
              <Input type="search" aria-label="Search projects" placeholder="Search projects…"
                value={projectSearch} onChange={event => setProjectSearch(event.target.value)}
                className="h-8 text-xs" />
              <p className="px-2 py-1 text-[10px] text-collab-500">Recently updated</p>
              {recentProjects.map(project => (
                <Link onClick={onNavigate} key={project.id} href={`${workspaceBase}/projects/${project.slug}`}
                  className={cn("flex items-center gap-2.5 rounded-lg px-2 py-1.5 text-sm transition-colors",
                    pathname === `${workspaceBase}/projects/${project.slug}`
                      ? "text-white bg-collab-800" : "text-collab-400 hover:text-white hover:bg-collab-900")}>
                  <span className="h-2 w-2 shrink-0 rounded-full" style={{ backgroundColor: project.color || "#6366f1" }} />
                  <span className="truncate">{project.name}</span>
                </Link>
              ))}
              {recentProjects.length === 0 && <p className="px-2 py-1 text-xs text-collab-500">
                {projectsLoading ? "Loading projects…" : projectsError ? "Could not load projects." : projectSearch ? "No matching projects." : "No projects yet."}
              </p>}
            </div>
          )}
        </div>

        {/* Views Section */}
        <div>
          <Link onClick={onNavigate}
            href={`${workspaceBase}/views`}
            className={cn(
              "flex items-center gap-4 rounded-lg px-2 py-2 text-sm font-medium transition-all duration-150 group",
              pathname === `${workspaceBase}/views`
                ? "bg-collab-800 text-white"
                : "text-collab-400 hover:text-white hover:bg-collab-800"
            )}
          >
            <Eye className={cn("h-4 w-4", pathname === `${workspaceBase}/views` ? "text-white" : "text-collab-500")} />
            <span>Views</span>
            <button
              onClick={(e) => { e.preventDefault(); e.stopPropagation(); setShowCreateViewModal(true); }}
              className="ml-auto p-1 hover:bg-collab-700 rounded transition-colors opacity-0 group-hover:opacity-100"
            >
              <Plus className="h-3.5 w-3.5 text-collab-500" />
            </button>
          </Link>

          {/* Starred Views */}
          {starredViews.length > 0 && (
            <div className="mt-1 space-y-0.5 ml-6 pl-3 border-l border-collab-700">
              {starredViews.map((view: any) => (
                <Link onClick={onNavigate}
                  key={view.id}
                  href={`${workspaceBase}/views/${view.slug || view.id}`}
                  className={cn(
                    "flex items-center gap-2.5 px-2 py-1.5 rounded-lg text-sm transition-all duration-150",
                    section === "views" && subsection === (view.slug || view.id)
                      ? "text-white bg-collab-800"
                      : "text-collab-400 hover:text-white hover:bg-collab-900"
                  )}
                >
                  <Star className="h-3 w-3 text-amber-400 fill-amber-400 flex-shrink-0" />
                  <span className="truncate">{view.name}</span>
                </Link>
              ))}
            </div>
          )}
        </div>

        {/* Apps Section */}
        {installedApps.length > 0 && (
          <div>
            <div className="px-2 py-1.5 text-[10px] font-semibold uppercase tracking-wider text-collab-500">
              Apps
            </div>
            <div className="space-y-0.5">
              {installedApps.map((installation: any) => (
                <Link onClick={onNavigate}
                  key={installation.id}
                  href={`${workspaceBase}/apps/${installation.app.slug}`}
                  className={cn(
                    "flex items-center gap-4 rounded-lg px-2 py-2 text-sm transition-all duration-150",
                    section === "apps" && subsection === installation.app.slug
                      ? "bg-collab-800 text-white"
                      : "text-collab-400 hover:text-white hover:bg-collab-800"
                  )}
                >
                  {installation.app.iconUrl ? (
                    <Image
                      src={installation.app.iconUrl}
                      unoptimized
                      alt={installation.app.name}
                      width={16}
                      height={16}
                      className="rounded flex-shrink-0"
                    />
                  ) : (
                    <Grid3X3 className="h-4 w-4 text-collab-500 flex-shrink-0" />
                  )}
                  <span className="truncate">{installation.app.name}</span>
                </Link>
              ))}
            </div>
          </div>
        )}
      </div>

      {/* Footer */}
      <div className="mt-auto px-2 pb-4 space-y-1">
        {/* User Menu */}
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <button className="flex items-center gap-3 w-full p-2 rounded-lg hover:bg-collab-800 transition-colors group">
              <UserAvatar user={userData} size="lg" className="ring-1 ring-collab-700" />
              <div className="flex-1 text-left min-w-0">
                <p className="text-sm text-white truncate">{userData?.name || "User"}</p>
              </div>
              <ChevronDown className="h-4 w-4 text-collab-500 group-hover:text-collab-400 transition-colors flex-shrink-0" />
            </button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" className="w-56 bg-collab-900 border-collab-700">
            <DropdownMenuItem
              onClick={() => {
                  if (currentWorkspace) {
                    onNavigate?.();
                    router.push(`${workspaceBase}/profile`);
                  }
                }}
              disabled={!currentWorkspace}
              className="text-collab-400 hover:text-white focus:bg-collab-800"
            >
              <Settings className="mr-2 h-4 w-4" /> Settings
            </DropdownMenuItem>
            <DropdownMenuSeparator className="bg-collab-700" />
            <DropdownMenuItem
              onClick={handleSignOut}
              className="text-red-400 hover:text-red-300 focus:bg-red-500/10"
            >
              <LogOut className="mr-2 h-4 w-4" /> Sign out
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </div>

      {/* Modals */}
      <CreateViewModal
        isOpen={showCreateViewModal}
        onClose={() => setShowCreateViewModal(false)}
        workspaceId={currentWorkspace?.id || ""}
      />
      <CreateProjectModal
        isOpen={showCreateProjectModal}
        onClose={() => setShowCreateProjectModal(false)}
        workspaceId={currentWorkspace?.id || ""}
      />
    </div>
  );
}
