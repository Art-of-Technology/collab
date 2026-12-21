"use client";

import { useState } from "react";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group";
import type { PageView } from "@/lib/hosted-pages";

export interface PageManagement extends Pick<PageView, "visibility" | "sharedWith"> {
  updatedAt: string;
  workspaceName: string;
  members: { id: string; name: string }[];
  isOwner: boolean;
}

export function PageVisibilityControl({ id, updatedAt, workspaceName, visibility, sharedWith, members, isOwner }: PageManagement & { id: string }) {
  const [open, setOpen] = useState(false);
  const [saved, setSaved] = useState(() => ({
    visibility, updatedAt,
    sharedWith: sharedWith.filter(id => members.some(member => member.id === id)),
  }));
  const [draft, setDraft] = useState(saved);
  const [saving, setSaving] = useState(false);
  const [failed, setFailed] = useState(false);
  const choices = {
    private: isOwner ? "Only me" : "Only the owner",
    workspace: `Everyone in ${workspaceName}`,
    people: "Specific people",
  };

  async function save() {
    setSaving(true);
    setFailed(false);
    const shareWith = draft.visibility === "people" ? draft.sharedWith : undefined;
    try {
      const response = await fetch(`/api/pages/${encodeURIComponent(id)}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ visibility: draft.visibility, shareWith, expectedUpdatedAt: saved.updatedAt }),
      });
      if (!response.ok) throw new Error("Visibility update failed");
      const { page } = await response.json();
      setSaved({ updatedAt: page.updatedAt, visibility: draft.visibility, sharedWith: shareWith ?? saved.sharedWith });
      setOpen(false);
    } catch {
      setFailed(true);
    } finally {
      setSaving(false);
    }
  }

  return (
    <Dialog open={open} onOpenChange={next => {
      if (saving) return;
      setDraft(saved);
      setFailed(false);
      setOpen(next);
    }}>
      <DialogTrigger asChild>
        <Button variant="outline" size="sm">Visibility</Button>
      </DialogTrigger>
      <DialogContent className="max-h-[90dvh] max-w-sm overflow-auto border-collab-700 bg-collab-900 text-sm text-collab-50">
        <DialogHeader>
          <DialogTitle>Page visibility</DialogTitle>
          <DialogDescription>The owner and creator keep access while they belong to the workspace.</DialogDescription>
        </DialogHeader>
        <RadioGroup
          aria-label="Visibility"
          disabled={saving}
          value={draft.visibility}
          onValueChange={(visibility: PageView["visibility"]) => setDraft({ ...draft, visibility })}
        >
          {Object.entries(choices).map(([value, label]) => (
            <label key={value} className="flex cursor-pointer items-center gap-2">
              <RadioGroupItem value={value} />
              {label}
            </label>
          ))}
        </RadioGroup>
        {draft.visibility === "people" && (
          <fieldset className="max-h-56 space-y-2 overflow-auto" disabled={saving}>
            <legend className="text-collab-400">Workspace members</legend>
            {!members.length && <p>No other members available.</p>}
            {members.map(member => (
              <label key={member.id} className="flex cursor-pointer items-center gap-2">
                <Checkbox
                  checked={draft.sharedWith.includes(member.id)}
                  onCheckedChange={checked => setDraft({
                    ...draft,
                    sharedWith: checked ? [...draft.sharedWith, member.id] : draft.sharedWith.filter(value => value !== member.id),
                  })}
                />
                <span className="truncate">{member.name}</span>
              </label>
            ))}
          </fieldset>
        )}
        {failed && <p role="alert">Couldn’t save visibility. Reload the page to check the latest settings.</p>}
        <Button onClick={save} disabled={saving || (draft.visibility === "people" && !draft.sharedWith.length)}>
          {saving ? "Saving…" : "Save"}
        </Button>
      </DialogContent>
    </Dialog>
  );
}
