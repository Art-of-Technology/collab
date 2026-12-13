"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";

const levels = { OWNER: "Owner", ADMIN: "Admin", STANDARD: "Member" };

interface TransferData {
  candidates: { userId: string; name: string | null; level: keyof typeof levels }[];
  history: {
    previousOwnerId: string;
    previousName: string | null;
    newOwnerId: string;
    newName: string | null;
    createdAt: string;
  }[];
}

interface TransferProps {
  workspaceId: string;
  workspaceName: string;
  open: boolean;
  onClose: () => void;
  onResult: (message: string) => Promise<void>;
}

// Keep this Owner-only response local to the mounted viewer and workspace.
function useTransferData(url: string, revision = 0) {
  const [data, setData] = useState<TransferData | null>(null);
  const [error, setError] = useState(false);
  useEffect(() => {
    let current = true;
    setData(null);
    setError(false);
    async function read() {
      try {
        const response = await fetch(url, { cache: "no-store" });
        if (!response.ok) throw new Error();
        const result = await response.json();
        if (current) setData(result);
      } catch {
        if (current) setError(true);
      }
    }
    read();
    return () => { current = false; };
  }, [url, revision]);
  return { data, error };
}

function TransferDialog({ url, workspaceName, onClose, onResult }: Pick<TransferProps, "workspaceName" | "onClose" | "onResult"> & { url: string }) {
  const { data, error } = useTransferData(url);
  const [recipientId, setRecipientId] = useState("");
  const [typedName, setTypedName] = useState("");
  const [busy, setBusy] = useState(false);
  const submitted = useRef(false);
  const candidates = useMemo(() => {
    const people = data?.candidates ?? [];
    const counts = new Map<string, number>();
    const names = people.map(person => person.name?.trim().replace(/\s+/g, " ") || person.userId);
    for (const name of names) counts.set(name, (counts.get(name) ?? 0) + 1);
    return people.map((person, index) => ({
      ...person,
      label: counts.get(names[index]) === 1 ? names[index] : `${names[index]} (${person.userId})`,
    }));
  }, [data]);
  const recipient = candidates.find(person => person.userId === recipientId);
  const name = recipient?.label;
  const ready = recipient && typedName === workspaceName && typedName.length > 0;

  async function transfer() {
    if (!ready || submitted.current) return;
    submitted.current = true;
    setBusy(true);
    let message = "Could not confirm the transfer. Check the refreshed Members list.";
    try {
      const response = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ recipientId, workspaceName: typedName }),
      });
      const result = await response.json();
      if (response.ok && result.transferred === true) message = `${name} is now the primary owner. You remain an Owner.`;
      else if (typeof result.error === "string") message = result.error;
    } catch {
      // The response may have been lost after commit. Refresh without resubmitting.
    }
    await onResult(message);
  }

  return (
    <Dialog open onOpenChange={open => { if (!open && !submitted.current) onClose(); }}>
      <DialogContent className="max-h-[90vh] overflow-y-auto break-words">
        <DialogHeader>
          <DialogTitle>Transfer {workspaceName} to another member</DialogTitle>
          <DialogDescription>Ownership changes immediately when you confirm.</DialogDescription>
        </DialogHeader>
        {error ? <p role="alert">Could not load eligible people. Close and try again.</p>
          : !data ? <p role="status">Loading people…</p>
          : !candidates.length ? <p>You need another active person in this workspace to transfer ownership. Agent seats cannot take ownership.</p>
          : (
            <>
              <label className="grid min-w-0 gap-2 text-sm">
                New primary owner
                <select className="w-full min-w-0 rounded-md border bg-background p-2" value={recipientId} disabled={busy}
                  onChange={event => { setRecipientId(event.target.value); setTypedName(""); }}>
                  <option value="">Choose a person</option>
                  {candidates.map(person => (
                    <option key={person.userId} value={person.userId}>{person.label} ({levels[person.level]})</option>
                  ))}
                </select>
              </label>
              <ul className="list-disc pl-5 text-sm space-y-1" aria-live="polite">
                <li>{name || "The selected person"} becomes the primary owner. Only they can delete or transfer the workspace and remove or demote Owners.</li>
                <li>You stay in the workspace as an Owner.</li>
              </ul>
              <label className="grid gap-2 text-sm">
                <span>Type <strong className="whitespace-pre-wrap">{workspaceName}</strong> to confirm.</span>
                <Input value={typedName} disabled={!recipient || busy} autoComplete="off" onChange={event => setTypedName(event.target.value)} />
              </label>
            </>
          )}
        <DialogFooter>
          <Button variant="ghost" onClick={onClose} disabled={busy}>Cancel</Button>
          <Button disabled={!ready || busy} onClick={transfer}>{busy ? "Transferring…" : "Transfer ownership"}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

export default function WorkspaceTransfer({ workspaceId, workspaceName, open, onClose, onResult }: TransferProps) {
  const url = `/api/workspaces/${workspaceId}/members/transfer`;
  const [revision, setRevision] = useState(0);
  const { data, error } = useTransferData(url, revision);
  return (
    <>
      {open && (
        <TransferDialog key={workspaceName} url={url} workspaceName={workspaceName} onClose={onClose}
          onResult={async message => {
            await onResult(message);
            setRevision(value => value + 1);
          }} />
      )}
      {error && <p role="alert" className="text-sm">Could not load ownership history.</p>}
      {!!data?.history.length && (
        <section aria-label="Ownership history" className="space-y-2 text-sm break-words">
          <h4 className="text-xs font-medium uppercase tracking-wider text-collab-500">Ownership history</h4>
          {data.history.map(entry => (
            <p key={`${entry.createdAt}:${entry.previousOwnerId}:${entry.newOwnerId}`}>
              {entry.previousName || entry.previousOwnerId} transferred ownership to {entry.newName || entry.newOwnerId}
              {" · "}<time dateTime={entry.createdAt}>{new Date(entry.createdAt).toLocaleString()}</time>
            </p>
          ))}
        </section>
      )}
    </>
  );
}
