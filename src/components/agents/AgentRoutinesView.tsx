"use client";

import { useState, useTransition, type FormEvent } from 'react';
import { useRouter } from 'next/navigation';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Textarea } from '@/components/ui/textarea';
import type { RoutinesView } from '@/app/(main)/[workspaceId]/agents/[[...tab]]/read-routines';

type Project = RoutinesView['projects'][number];
type Routine = RoutinesView['routines'][number];
type RoutineFields = Pick<Routine, 'seatId' | 'title' | 'everyMinutes' | 'dailyCap' | 'spendCapUSD'> & { body: string };
type Change = Partial<RoutineFields> & { enabled?: boolean };

const minutes = new Intl.NumberFormat('en-US');
const dollars = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: 20 });
const selectClass = 'h-9 w-full rounded-md border border-input bg-background px-3 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring';

function RoutineForm({ projects, routine, limits, busy, error, save, cancel }: {
  projects: Project[];
  routine?: Routine;
  limits: RoutinesView['limits'];
  busy: boolean;
  error?: string;
  save: (projectSlug: string, change: Change, routine?: Routine) => void;
  cancel: () => void;
}) {
  const [projectId, setProjectId] = useState(routine?.projectId ?? projects[0].id);
  const project = projects.find(project => project.id === projectId) ?? projects[0];
  const retired = routine && !project.seats.some(seat => seat.id === routine.seatId);

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const spend = form.get('spendCapUSD');
    const fields: RoutineFields = {
      seatId: String(form.get('seatId')),
      title: String(form.get('title')).trim(),
      body: String(form.get('body')).trim(),
      everyMinutes: Number(form.get('everyMinutes')),
      dailyCap: Number(form.get('dailyCap')),
      spendCapUSD: spend === '' ? null : Number(spend),
    };
    // An interval in PATCH resets the next due time. Send only changed fields, plus the body for template validation.
    const change = routine
      ? Object.fromEntries(Object.entries(fields).filter(([key, value]) => key === 'body' || routine[key as keyof RoutineFields] !== value))
      : fields;
    save(project.slug, change, routine);
  }

  return <form onSubmit={submit} className="rounded-lg border p-4 text-sm" aria-label={routine ? 'Edit routine' : 'Add routine'}>
    <fieldset disabled={busy} className="min-w-0 space-y-4">
      <legend className="mb-3 font-medium">{routine ? 'Edit routine' : 'Add routine'}</legend>
      <div className="grid gap-3 sm:grid-cols-2">
        {!routine && <label className="grid gap-1">Project
          <select className={selectClass} value={project.id} onChange={event => setProjectId(event.target.value)}>
            {projects.map(option => <option key={option.id} value={option.id}>{option.name}</option>)}
          </select>
        </label>}
        <label className="grid gap-1">Seat
          <select key={project.id} name="seatId" required className={selectClass} defaultValue={routine?.seatId ?? project.seats[0]?.id}>
            {retired && <option value={routine.seatId}>{routine.seat ?? routine.seatId} (retired)</option>}
            {project.seats.map(seat => <option key={seat.id} value={seat.id}>{seat.name}</option>)}
          </select>
        </label>
      </div>
      <label className="grid gap-1">Title
        <Input name="title" required maxLength={255} defaultValue={routine?.title} />
      </label>
      <label className="grid gap-1">Body
        <Textarea name="body" required maxLength={50000} rows={6} defaultValue={routine?.body ?? ''} />
      </label>
      <div className="grid gap-3 sm:grid-cols-3">
        <label className="grid gap-1">Interval (minutes)
          <Input name="everyMinutes" type="number" required min={limits.minMinutes} max={limits.maxMinutes} defaultValue={routine?.everyMinutes ?? limits.minMinutes} />
        </label>
        <label className="grid gap-1">Daily cap
          <Input name="dailyCap" type="number" required min={1} max={limits.maxDailyCap} defaultValue={routine?.dailyCap ?? 3} />
        </label>
        <label className="grid gap-1">Spend cap (USD)
          <Input name="spendCapUSD" type="number" step="any" min={0} placeholder="No cap" defaultValue={routine?.spendCapUSD ?? ''} />
        </label>
      </div>
      {error && <p role="alert" className="text-destructive">{error}</p>}
      <div className="flex flex-wrap gap-2">
        <Button type="submit">Save routine</Button>
        <Button type="button" variant="outline" onClick={cancel}>Cancel</Button>
      </div>
    </fieldset>
  </form>;
}

export function AgentRoutinesView({ view }: { view: RoutinesView }) {
  const router = useRouter();
  const [editing, setEditing] = useState<{ routineId?: string } | null>(null);
  const [error, setError] = useState<{ routineId?: string; message: string } | null>(null);
  const [saving, setSaving] = useState(false);
  const [refreshing, startTransition] = useTransition();
  const busy = saving || refreshing;
  const addable = view.projects.filter(project => project.seats.length > 0);
  const projects = new Map(view.projects.map(project => [project.id, project]));

  function openEditor(routineId?: string) {
    setError(null);
    setEditing({ routineId });
  }

  function closeEditor() {
    setError(null);
    setEditing(null);
  }

  async function save(projectSlug: string, change: Change, routine?: Routine) {
    if (change.spendCapUSD === 0) {
      setError({ routineId: routine?.id, message: 'Enter a spend cap greater than zero or leave it blank.' });
      return;
    }
    setSaving(true);
    setError(null);
    const path = `/api/workspaces/${encodeURIComponent(view.workspace.id)}/projects/${encodeURIComponent(projectSlug)}/routines`;
    try {
      const response = await fetch(routine ? `${path}/${encodeURIComponent(routine.id)}` : path, {
        method: routine ? 'PATCH' : 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(change),
      });
      if (response.ok) {
        closeEditor();
        startTransition(() => router.refresh());
        return;
      }
      const reply = await response.json().catch(() => ({}));
      const message = reply.error === 'template_required' && reply.missingSections?.length
        ? `Add the missing Task template headings to the body. ${reply.missingSections.join(', ')}.`
        : reply.error_description || reply.issues?.map((issue: { message: string }) => issue.message).join(' ') || 'The routine could not be saved.';
      setError({ routineId: routine?.id, message });
    } catch {
      setError({ routineId: routine?.id, message: 'The routine could not be saved.' });
    } finally {
      setSaving(false);
    }
  }

  return <div className="space-y-4">
    {addable.length > 0 && (editing && !editing.routineId
      ? <RoutineForm projects={addable} limits={view.limits} busy={busy} error={error?.message} save={save} cancel={closeEditor} />
      : <Button type="button" disabled={busy || !!editing} onClick={() => openEditor()}>Add routine</Button>)}
    {view.routines.length === 0 ? <p className="rounded-lg border p-4 text-sm text-muted-foreground">No routines in the projects you can read.</p> :
      <ul aria-label="Routines" className="space-y-4">{view.routines.map(routine => {
        const project = projects.get(routine.projectId);
        const switchProjectSlug = project?.slug ?? routine.stopProjectSlug;
        const rowError = error?.routineId === routine.id ? error.message : undefined;
        return <li key={routine.id} className="space-y-3 rounded-lg border p-4 text-sm">
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div className="min-w-0 break-words">
              <h2 className="font-medium">{routine.title}</h2>
              <p className="text-muted-foreground">{routine.seat ?? routine.seatId}{routine.project && ` · ${routine.project}`}</p>
            </div>
            {(project || switchProjectSlug) && <div className="flex flex-wrap gap-2">
              {project && <Button type="button" variant="outline" size="sm" disabled={busy || !!editing} onClick={() => openEditor(routine.id)}>Edit</Button>}
              {switchProjectSlug && <Button type="button" variant="outline" size="sm" disabled={busy || !!editing} onClick={() => save(switchProjectSlug, { enabled: !routine.enabled }, routine)}>
                {routine.enabled ? 'Switch off' : 'Switch on'}
              </Button>}
            </div>}
          </div>
          <dl className="flex flex-wrap gap-x-5 gap-y-2">
            <div><dt className="text-muted-foreground">Interval</dt><dd>{minutes.format(routine.everyMinutes)} minutes</dd></div>
            <div><dt className="text-muted-foreground">Daily cap</dt><dd>{routine.dailyCap}</dd></div>
            <div><dt className="text-muted-foreground">Spend cap</dt><dd>{routine.spendCapUSD === null ? 'None' : dollars.format(routine.spendCapUSD)}</dd></div>
            <div><dt className="text-muted-foreground">Next due</dt><dd><time dateTime={routine.nextDueAt}>{routine.nextDueAt.slice(0, 16).replace('T', ' ')} UTC</time></dd></div>
            <div><dt className="text-muted-foreground">State</dt><dd>{routine.enabled ? 'On' : 'Off'}</dd></div>
          </dl>
          {routine.pausedReason && <p className="break-words text-muted-foreground">{routine.pausedReason}</p>}
          {project && editing?.routineId === routine.id
            ? <RoutineForm projects={[project]} routine={routine} limits={view.limits} busy={busy} error={rowError} save={save} cancel={closeEditor} />
            : rowError && <p role="alert" className="text-destructive">{rowError}</p>}
        </li>;
      })}</ul>}
  </div>;
}
