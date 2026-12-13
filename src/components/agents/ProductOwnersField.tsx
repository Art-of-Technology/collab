"use client";

import { useEffect, useState } from "react";
import { Button } from "@/components/ui/button";

interface Owners {
  people: { id: string; name: string }[];
  userIds: string[];
}

export function ProductOwnersField({ workspaceId, projectSlug }: { workspaceId: string; projectSlug: string }) {
  const url = `/api/workspaces/${encodeURIComponent(workspaceId)}/projects/${encodeURIComponent(projectSlug)}/product-owners`;
  const [saved, setSaved] = useState<Owners | null>(null);
  const [draft, setDraft] = useState<string[] | null>(null);
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState("");

  useEffect(() => {
    let active = true;
    fetch(url).then(async response => {
      const body = await response.json();
      if (!active) return;
      if (response.ok) setSaved(body);
      else setMessage(response.status === 403
        ? "Only workspace owners and admins can manage product owners."
        : "Could not load product owners.");
    }).catch(() => { if (active) setMessage("Could not load product owners."); });
    return () => { active = false; };
  }, [url]);

  async function save() {
    setSaving(true);
    setMessage("");
    try {
      const response = await fetch(url, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ userIds: draft }),
      });
      const body = await response.json();
      if (!response.ok) {
        setMessage(body.error || "Could not save product owners.");
        return;
      }
      setSaved(body);
      setDraft(null);
      setMessage("Product owners saved.");
    } catch {
      setMessage("Could not save product owners.");
    } finally {
      setSaving(false);
    }
  }

  if (!saved) return <p className="text-sm text-collab-500">{message || "Loading product owners…"}</p>;
  const selected = draft ?? saved.userIds;
  const changed = selected.length !== saved.userIds.length || selected.some(id => !saved.userIds.includes(id));

  return (
    <fieldset disabled={saving} className="space-y-3 text-sm">
      <legend className="font-medium">Product owners</legend>
      <p className="text-collab-500">Choose who can answer seat questions on issues they can access.</p>
      {!selected.length && <p>No product owners selected.</p>}
      <div className="max-h-60 space-y-2 overflow-y-auto">
        {saved.people.map(person => (
          <label key={person.id} className="flex items-center gap-2">
            <input type="checkbox" checked={selected.includes(person.id)} onChange={event => {
              setMessage("");
              setDraft(event.target.checked ? [...selected, person.id] : selected.filter(id => id !== person.id));
            }} />
            {person.name}
          </label>
        ))}
      </div>
      <Button type="button" disabled={!changed || saving} onClick={save}>
        {saving ? "Saving…" : "Save product owners"}
      </Button>
      <p role="status">{message}</p>
    </fieldset>
  );
}
