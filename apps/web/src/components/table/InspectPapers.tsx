import type { JournalRecord } from '@stagehand/shared';

import { RichTextView } from '@/components/records/RichTextView';
import type { InvestigateButton } from '@/play/table';

/** Paper on the table: warm off-white, ink, a soft shadow. */
export const PAPER_CLASS = 'bg-[#f4efe2] text-stone-900 font-serif shadow-lg';

/**
 * The paper sign above the inspect stage (F3.5b): the record's name. Plain DOM with no React
 * context: it is drawn inside the 3D scene (drei `Html`).
 */
export function InspectTitle({ name }: { name: string | null }) {
  return (
    <div className={`${PAPER_CLASS} rounded-sm px-6 py-3 text-center`}>
      <h2 className="truncate text-3xl font-semibold">{name ?? '…'}</h2>
    </div>
  );
}

interface InspectCardProps {
  /** Undefined while it loads. */
  record: JournalRecord | undefined;
  canWrite: boolean;
  onPostNote: () => void;
  onClose: () => void;
  /** Investigating (D-78): which button shows left of Post note, and what it does. */
  investigate?: {
    button: InvestigateButton;
    /** The card shows the hidden details instead of the public description. */
    showing: boolean;
    onAsk: () => void;
    onShow: (details: boolean) => void;
    /** Why the last request was refused, if it was. */
    error: string | null;
  };
}

const BUTTON = 'rounded px-4 py-1 shadow';

/** Investigate, Waiting on GM…, View more or Show less (D-78); nothing for `none`. */
function InvestigateControl({
  button,
  onAsk,
  onShow,
}: {
  button: InvestigateButton;
  onAsk: () => void;
  onShow: (details: boolean) => void;
}) {
  switch (button) {
    case 'none':
      return null;
    case 'waiting':
      return (
        <button
          type="button"
          className={`${BUTTON} cursor-not-allowed bg-stone-300 text-stone-500 shadow-none`}
          disabled
        >
          Waiting on GM…
        </button>
      );
    case 'investigate':
      return (
        <button type="button" className={`${BUTTON} bg-sky-200 hover:bg-sky-300`} onClick={onAsk}>
          Investigate
        </button>
      );
    case 'view-more':
    case 'show-less': {
      const more = button === 'view-more';
      return (
        <button
          type="button"
          className={`${BUTTON} bg-sky-200 hover:bg-sky-300`}
          onClick={() => {
            onShow(more);
          }}
        >
          {more ? 'View more' : 'Show less'}
        </button>
      );
    }
  }
}

/**
 * The paper card in front of the inspect stage (F3.5b): what the player can see, the record's
 * public description, with Post note and a close mark; and (D-78) the way to ask the GM to
 * investigate it, then to read its hidden details once shared.
 */
export function InspectCard({
  record,
  canWrite,
  onPostNote,
  onClose,
  investigate,
}: InspectCardProps) {
  const details =
    investigate?.showing === true && record?.hiddenDetails != null ? record.hiddenDetails : null;
  return (
    <section
      aria-label="Inspecting"
      className={`${PAPER_CLASS} flex h-full w-full flex-col gap-3 rounded-sm px-7 pt-5 pb-4`}
    >
      <div className="min-h-0 flex-1 overflow-y-auto text-xl leading-relaxed">
        {record === undefined ? (
          <p className="text-stone-600">Looking closer…</p>
        ) : (
          <RichTextView value={details ?? record.publicDescription} />
        )}
      </div>
      {investigate?.error != null && (
        <p role="alert" className="text-base text-red-800">
          {investigate.error}
        </p>
      )}
      <div className="flex items-center justify-between text-lg">
        <button
          type="button"
          className="rounded px-2 py-1 underline-offset-4 hover:underline"
          aria-label="Stop inspecting"
          onClick={onClose}
        >
          ✕ Close
        </button>
        <div className="flex items-center gap-2">
          {investigate !== undefined && (
            <InvestigateControl
              button={investigate.button}
              onAsk={investigate.onAsk}
              onShow={investigate.onShow}
            />
          )}
          {canWrite && (
            <button
              type="button"
              className={`${BUTTON} bg-yellow-200 hover:bg-yellow-300`}
              disabled={record === undefined}
              onClick={onPostNote}
            >
              Post note
            </button>
          )}
        </div>
      </div>
    </section>
  );
}
