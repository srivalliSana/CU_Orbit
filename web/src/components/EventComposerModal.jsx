import React, { useState } from 'react';

// `datetime-local`'s value has no timezone — it's always read/written in the
// browser's local time, which is exactly what we want for "the event is at
// 3pm here", so no UTC conversion happens on either side of this helper.
const toLocalInputValue = (date) => {
  const pad = (n) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
};

export default function EventComposerModal({ onCreate, onClose }) {
  const [title, setTitle] = useState('');
  const [description, setDescription] = useState('');
  const [eventAt, setEventAt] = useState(() => toLocalInputValue(new Date(Date.now() + 60 * 60000)));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);

  const submit = async (e) => {
    e.preventDefault();
    if (!title.trim()) {
      setError('Give the event a title.');
      return;
    }
    const when = new Date(eventAt);
    if (isNaN(when) || when.getTime() < Date.now() + 60000) {
      setError('Pick a time at least a minute from now.');
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await onCreate({ title: title.trim(), description: description.trim() || undefined, eventAt: when.toISOString() });
    } catch (e) {
      setError(e.message || 'Could not create that event.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4" onClick={onClose}>
      <form
        onSubmit={submit}
        onClick={(e) => e.stopPropagation()}
        className="max-h-[90vh] w-full max-w-sm overflow-y-auto rounded-2xl bg-white p-5 shadow-xl dark:bg-slate-900"
      >
        <div className="mb-3 flex items-center justify-between">
          <h2 className="text-sm font-semibold text-slate-800 dark:text-slate-100">📅 Create event</h2>
          <button type="button" onClick={onClose} aria-label="Close" className="text-slate-400 hover:text-slate-600">✕</button>
        </div>

        {error && <p role="alert" className="mb-2 text-xs text-red-600">{error}</p>}

        <input
          autoFocus
          value={title}
          onChange={(e) => setTitle(e.target.value)}
          placeholder="Event title"
          className="w-full rounded-lg bg-slate-100 px-3 py-2 text-sm outline-none focus:ring-2 focus:ring-accent-500/40 dark:bg-slate-800 dark:text-slate-200"
        />

        <textarea
          value={description}
          onChange={(e) => setDescription(e.target.value)}
          placeholder="Description (optional)"
          rows={2}
          className="mt-2 w-full rounded-lg bg-slate-100 px-3 py-2 text-sm outline-none focus:ring-2 focus:ring-accent-500/40 dark:bg-slate-800 dark:text-slate-200"
        />

        <label className="mt-3 block text-xs font-medium text-slate-500 dark:text-slate-400">
          When
          <input
            type="datetime-local"
            value={eventAt}
            onChange={(e) => setEventAt(e.target.value)}
            className="mt-1 w-full rounded-lg bg-slate-100 px-3 py-2 text-sm outline-none focus:ring-2 focus:ring-accent-500/40 dark:bg-slate-800 dark:text-slate-200"
          />
        </label>

        <button
          type="submit"
          disabled={busy}
          className="mt-4 w-full rounded-lg bg-accent-600 px-4 py-2 text-sm font-medium text-white hover:bg-accent-700 disabled:opacity-50"
        >
          {busy ? 'Creating…' : 'Create event'}
        </button>
      </form>
    </div>
  );
}
