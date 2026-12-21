import { useEffect, useRef, useState, type ClipboardEvent, type DragEvent, type ReactNode } from 'react';
import { IconRedo, IconUndo, IconX } from './icons';
import { useThemeColors } from '../theme';
import {
  NOTE_IMAGE_TYPES,
  isNoteImageType,
  sameNoteHtml,
  sanitiseNoteHtml,
} from '../utils/noteHtml';
import { createNoteCommitQueue, flushNoteBeforeUnload, noteDraftIsCurrent } from '../utils/noteCommit';
import { useDialogFocus } from '../utils/dialogFocus';
import { noteBytes, noteCommitDecision, noteStorageLimit } from '../utils/tabs';

interface Props {
  open: boolean;
  /** The chart the note belongs to: a pending commit never crosses charts. */
  chartId: string;
  chartTitle: string;
  html: string;
  onChange: (html: string) => void;
  onClose: () => void;
  /**
   * Persist the chart synchronously after the unload flush committed a note.
   * The normal tab write is debounced and would lose the note to a frozen page.
   */
  onFlush?: () => void;
  onUndo: () => void;
  onRedo: () => void;
  canUndo: boolean;
  canRedo: boolean;
  /** The last automatic write was refused (storage full or blocked). */
  storageError?: boolean;
}

const MIN_NOTE_ZOOM = 0.6;
const MAX_NOTE_ZOOM = 2.4;
const MAX_IMAGE_EDGE = 1400;

/** Count user-perceived characters, not UTF-16 code units. */
function countGraphemes(text: string): number {
  if (typeof Intl !== 'undefined' && 'Segmenter' in Intl) {
    const segmenter = new Intl.Segmenter(undefined, { granularity: 'grapheme' });
    let count = 0;
    for (const _segment of segmenter.segment(text)) count += 1;
    return count;
  }
  return Array.from(text).length;
}
/**
 * How long typing settles before the note is sanitised and committed.
 *
 * The sanitizer is linear now, but a note can be megabytes and it runs on the
 * whole document: doing it on every keystroke is wasted work when the next
 * keystroke is 50 ms away. Blur and toolbar actions commit immediately; typing
 * and paste wait for the delay, and closing the notebook flushes it.
 */
const COMMIT_DELAY_MS = 250;

/**
 * A per-chart notebook.
 *
 * It is a modal on purpose: while a note is open the chart controls behind it
 * are unavailable, and only the close button ends the note. The notebook keeps
 * its own undo/redo controls, wired to the chart history, so a mistyped note
 * can still be corrected. Everything typed is written straight into the chart,
 * which persists it automatically until the browser's storage is full; the
 * note refuses to grow past what is left, and a refused write is said here
 * rather than only behind the modal.
 */
export function Notebook({
  open,
  chartId,
  chartTitle,
  html,
  onChange,
  onClose,
  onFlush,
  onUndo,
  onRedo,
  canUndo,
  canRedo,
  storageError = false,
}: Props) {
  const editorRef = useRef<HTMLDivElement | null>(null);
  const dialogRef = useRef<HTMLElement | null>(null);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const fileRef = useRef<HTMLInputElement | null>(null);
  /**
   * The debounced commit. It carries the chart and the writer of the draft it
   * holds, so flushing after a tab switch still writes the right chart.
   */
  const commits = useRef(createNoteCommitQueue(COMMIT_DELAY_MS)).current;
  /** The chart the editor's content was loaded from. */
  const loadedChart = useRef<string | null>(null);
  /**
   * The last html this editor itself wrote to the chart, tied to the editor
   * node that wrote it. A prop equal to it is the echo of our own commit, not
   * an external change: mirroring or cancelling on it would drop a keystroke
   * typed before the passive effect ran.
   */
  const written = useRef<{ html: string; editor: HTMLDivElement } | null>(null);
  /**
   * The newest note prop of this render.
   *
   * A debounced commit was typed against the note as it was; if an undo or
   * redo replaced it in the meantime, the draft must be dropped rather than
   * written back over the restored text. A chart switch is different: the
   * draft still belongs to the chart it was typed into and is flushed there.
   */
  const latest = useRef({ chartId, html, onChange });
  latest.current = { chartId, html, onChange };
  /** Whether the dialog was open on the previous run of the load effect. */
  const wasOpen = useRef(false);

  // The dialog is modal (`aria-modal`), so it must actually keep focus: Tab
  // cycles inside it, Escape closes it, and focus returns to the opener. The
  // app shell's own trap excludes the notebook, so this is the one owner. It
  // runs before the load effect below, so the opener is what it remembers.
  useDialogFocus(open, dialogRef, onClose);
  const colors = useThemeColors();
  const [zoom, setZoom] = useState(1);
  const [imageError, setImageError] = useState('');
  const [saveError, setSaveError] = useState('');

  // Load the chart's note once the editor exists. Later external changes
  // (undo/redo) are mirrored, while ordinary typing is left alone so the
  // caret does not jump. The stored HTML is untrusted, so it is sanitised
  // here as well as when it was committed.
  useEffect(() => {
    const editor = editorRef.current;
    const reopening = open && !wasOpen.current;
    wasOpen.current = open;
    if (!open || !editor) return;
    const switched = loadedChart.current !== null && loadedChart.current !== chartId;
    if (switched) {
      // Another chart is taking over the editor: the pending draft belongs to
      // the chart it was typed into, so commit it there before switching.
      commits.flush();
      // What was written belongs to the chart just left: the mirror below
      // loads the new chart's note, which is not our own write.
      written.current = null;
    }
    // The echo of this editor's own commit is not an external change. A
    // keystroke typed before this effect runs leaves a pending draft, and the
    // committed html must not cancel it and overwrite the typed text.
    const own = written.current?.editor === editor ? written.current.html : null;
    if (!switched && html !== own) {
      // The note on screen is being replaced from outside: a debounced commit
      // still holding the old text must not write it back over the change.
      commits.cancel();
    }
    if (html !== own) {
      // The editor is about to hold something other than our last write (an
      // undo, a redo, a restored note), so that write is no longer its echo.
      // Keeping the stale value would make a later redo back to it look like
      // our own commit and be skipped, leaving the old text on screen to be
      // committed over the redo on the next blur.
      written.current = null;
      const safe = sanitiseNoteHtml(html);
      // The browser's serialisation of what we wrote is not byte-identical to
      // the sanitiser's (attribute quoting, `<br>`), and rewriting innerHTML for
      // that would move the caret to the start after every commit.
      if (!sameNoteHtml(editor.innerHTML, safe)) editor.innerHTML = safe;
    }
    loadedChart.current = chartId;
    // Focus only when the note opens or another chart takes it over. The
    // effect also runs on every html change, and focusing there would pull
    // the caret out of the toolbar just after Undo or Redo was pressed.
    if (reopening || switched) editor.focus();
  }, [open, html, chartId, commits]);

  // Closing without a blur (Escape, tab switch) must not drop the last
  // keystrokes. The queue remembers the chart it was typed into, so flushing
  // is safe even when the close is the first thing that happens after a switch.
  useEffect(() => {
    if (!open) commits.flush();
  }, [open, commits]);

  // Unmount (a reload of the shell, a route change) is the last chance.
  useEffect(
    () => () => {
      commits.flush();
    },
    [commits],
  );

  // A hidden page may be frozen before React renders another note commit:
  // flush while the draft and its chart are still known, then persist the
  // state the commit wrote instead of waiting for the tab debounce.
  useEffect(() => {
    if (!open) return;
    const flush = () => flushNoteBeforeUnload(commits, onFlush ?? (() => {}));
    const onVisibility = () => {
      if (document.visibilityState === 'hidden') flush();
    };
    window.addEventListener('pagehide', flush);
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      window.removeEventListener('pagehide', flush);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [open, commits, onFlush]);

  // React registers wheel listeners as passive, so `preventDefault` in a JSX
  // handler is ignored and the browser zooms the whole app. A native listener
  // with `{ passive: false }` keeps Ctrl/Cmd+wheel inside the note.
  useEffect(() => {
    const element = scrollRef.current;
    if (!open || !element) return;
    const onWheel = (event: WheelEvent) => {
      if (!(event.ctrlKey || event.metaKey)) return;
      event.preventDefault();
      setZoom((current) =>
        Math.min(MAX_NOTE_ZOOM, Math.max(MIN_NOTE_ZOOM, current * (event.deltaY < 0 ? 1.12 : 1 / 1.12))),
      );
    };
    element.addEventListener('wheel', onWheel, { passive: false });
    return () => element.removeEventListener('wheel', onWheel);
  }, [open]);

  if (!open) return null;

  /** Sanitise, check the budget, and commit a draft to the chart that wrote it. */
  const commitDraft = (draftHtml: string, baseHtml: string, write: (html: string) => void) => {
    // One allowlist for typed and stored notes alike.
    const next = sanitiseNoteHtml(draftHtml);
    // A note is stored with the chart in localStorage, so the editor must
    // refuse before the write fails rather than after: an image-bearing note
    // is the one field that can outgrow the whole quota. A shrinking edit is
    // always kept, even while the note is still above the cap.
    const decision = noteCommitDecision(next, baseHtml, noteStorageLimit());
    setSaveError(decision.message ?? '');
    if (!decision.commit) return;
    // A blur with no edits is not a change: committing it would push an
    // identical snapshot and make the first Undo appear to do nothing.
    if (next !== baseHtml) {
      write(next);
      const editor = editorRef.current;
      written.current = editor ? { html: next, editor } : null;
    }
  };

  /** Commit the editor's current content at once (blur, close, toolbar). */
  const sync = () => {
    commits.cancel();
    const editor = editorRef.current;
    if (!editor) return;
    commitDraft(editor.innerHTML, html, onChange);
  };

  /** Commit after typing pauses; blur and the toolbar commit at once. */
  const scheduleSync = () => {
    const editor = editorRef.current;
    if (!editor) return;
    // The writer is captured with the draft: a flush after the user switched
    // charts still updates the chart the text was typed into.
    commits.schedule({ chartId, html: editor.innerHTML }, (draftHtml) => {
      // An external change (undo/redo) may have replaced the note before this
      // debounce fired: the draft was typed against the old text.
      if (!noteDraftIsCurrent(chartId, html, latest.current.chartId, latest.current.html)) return;
      commitDraft(draftHtml, html, onChange);
    });
  };

  const onPaste = (event: ClipboardEvent<HTMLDivElement>) => {
    const pasted = event.clipboardData?.getData('text/html');
    if (!pasted) return;
    // Rich clipboard content is untrusted HTML. Sanitise it *before* it lands
    // in the editor, instead of leaving a script/event handler live until the
    // next commit; plain text is inserted by the browser as text, which is
    // already safe.
    event.preventDefault();
    document.execCommand('insertHTML', false, sanitiseNoteHtml(pasted));
    scheduleSync();
  };

  const onDrop = (event: DragEvent<HTMLDivElement>) => {
    const dropped = event.dataTransfer?.getData('text/html');
    const plain = event.dataTransfer?.getData('text/plain');
    if (!dropped && !plain) return;
    // Dropped markup is exactly as untrusted as pasted markup: without this,
    // the editor shows it live until the next commit sanitises it. Files and
    // text/uri-list drops are insertion requests with no rich payload, so
    // they keep the browser's plain handling below.
    event.preventDefault();
    // Focus first (FIX-C 5): a drop can land on an unfocused editor, where
    // `insertHTML`/`insertText` would no-op after the `preventDefault` —
    // the mirror of `exec` below and of the paste path, which only fires
    // once the editor already has focus.
    editorRef.current?.focus();
    if (dropped) {
      document.execCommand('insertHTML', false, sanitiseNoteHtml(dropped));
    } else if (plain) {
      document.execCommand('insertText', false, plain);
    }
    scheduleSync();
  };

  const exec = (command: string, value?: string) => {
    editorRef.current?.focus();
    document.execCommand(command, false, value);
    sync();
  };

  /** Shrink a picture before it is embedded, so notes stay storable. */
  const insertImage = (file: File | undefined) => {
    if (!file) return;
    if (!file.type.startsWith('image/')) {
      setImageError('Choose an image file.');
      return;
    }
    // The picker offers only the types the sanitizer stores. Anything else
    // would show in the editor and silently disappear on the next commit.
    if (!isNoteImageType(file.type)) {
      setImageError('Choose a PNG, JPEG, GIF, WebP or BMP image.');
      return;
    }
    if (file.size > 12 * 1024 * 1024) {
      setImageError('Images must be smaller than 12 MB.');
      return;
    }

    // Reading and shrinking the file is async. Capture the chart and the
    // editor node it was picked in: if the notebook is closed and reopened on
    // another chart (a new editor node) or the chart switches, the image must
    // not be inserted there and its draft must not be committed against the
    // old note.
    const pickedChart = chartId;
    const pickedEditor = editorRef.current;
    const stillHere = () =>
      latest.current.chartId === pickedChart && editorRef.current === pickedEditor;

    const embed = (dataUrl: string) => {
      if (!stillHere()) return;
      // Refuse before the picture lands in the editor: the note shares
      // localStorage with the whole chart, and a rejected commit would leave
      // an image on screen that was never saved.
      const budget = noteStorageLimit();
      const current = editorRef.current?.innerHTML ?? latest.current.html;
      if (
        budget.kind === 'available' &&
        noteBytes(current) + noteBytes(dataUrl) > budget.bytes
      ) {
        setImageError(
          'This picture would push the note past what this browser can store. Remove something first, or free up site storage.',
        );
        return;
      }
      setImageError('');
      const editor = editorRef.current;
      if (!editor) return;
      editor.focus();
      document.execCommand('insertImage', false, dataUrl);
      // Commit against the newest note of this chart and its newest writer,
      // not the render that started the decode: an undo during the read must
      // not be overwritten with the base it replaced.
      commits.cancel();
      commitDraft(editor.innerHTML, latest.current.html, latest.current.onChange);
    };

    const reader = new FileReader();
    reader.onload = () => {
      const raw = String(reader.result);
      const image = new Image();
      image.onload = () => {
        const scale = Math.min(
          1,
          MAX_IMAGE_EDGE / Math.max(image.width || 1, image.height || 1),
        );
        if (scale >= 1) {
          embed(raw);
          return;
        }
        const canvas = document.createElement('canvas');
        canvas.width = Math.max(1, Math.round(image.width * scale));
        canvas.height = Math.max(1, Math.round(image.height * scale));
        const context = canvas.getContext('2d');
        if (!context) {
          embed(raw);
          return;
        }
        context.drawImage(image, 0, 0, canvas.width, canvas.height);
        const type = file.type === 'image/png' ? 'image/png' : 'image/jpeg';
        embed(canvas.toDataURL(type, 0.86));
      };
      image.onerror = () => {
        if (stillHere()) setImageError('The image could not be read.');
      };
      image.src = raw;
    };
    reader.onerror = () => {
      if (stillHere()) setImageError('The image could not be read.');
    };
    reader.readAsDataURL(file);
  };

  const changeZoom = (factor: number) => {
    setZoom((current) =>
      Math.min(MAX_NOTE_ZOOM, Math.max(MIN_NOTE_ZOOM, current * factor)),
    );
  };

  const tool = (
    label: string,
    command: string,
    value?: string,
    content?: ReactNode,
    title?: string,
  ) => (
    <button
      type="button"
      className="note-tool"
      aria-label={label}
      title={title ?? label}
      onMouseDown={(event) => event.preventDefault()}
      onClick={() => exec(command, value)}
    >
      {content ?? label}
    </button>
  );

  return (
    <div className="notebook-backdrop" role="presentation">
      <section
        ref={dialogRef}
        className="notebook"
        role="dialog"
        aria-modal="true"
        aria-labelledby="notebook-title"
      >
        <header className="notebook-head">
          <div>
            <h2 id="notebook-title">Notes</h2>
            <p>
              {chartTitle || 'Untitled chart'} ·{' '}
              {storageError
                ? 'not stored: this browser refused the last write'
                : 'saved automatically in this chart'}
            </p>
          </div>
          <div className="notebook-history">
            <button
              type="button"
              className="note-tool"
              onClick={onUndo}
              disabled={!canUndo}
              title="Undo"
            >
              <IconUndo width={16} height={16} />
              Undo
            </button>
            <button
              type="button"
              className="note-tool"
              onClick={onRedo}
              disabled={!canRedo}
              title="Redo"
            >
              <IconRedo width={16} height={16} />
              Redo
            </button>
            <button
              type="button"
              className="notebook-close"
              aria-label="Close notes"
              title="Close notes"
              onClick={() => {
                sync();
                onClose();
              }}
            >
              <IconX width={16} height={16} />
            </button>
          </div>
        </header>

        <div className="notebook-toolbar" role="group" aria-label="Note formatting">
          <div className="note-tool-group">
            {tool('Bold', 'bold', undefined, <strong>B</strong>)}
            {tool('Italic', 'italic', undefined, <em>I</em>)}
            {tool('Underline', 'underline', undefined, <u>U</u>)}
            {tool('Strikethrough', 'strikeThrough', undefined, <s>S</s>)}
          </div>
          <div className="note-tool-group">
            {tool('Heading 1', 'formatBlock', '<h1>', 'H1', 'Big heading')}
            {tool('Heading 2', 'formatBlock', '<h2>', 'H2', 'Small heading')}
            {tool('Paragraph', 'formatBlock', '<p>', 'P', 'Normal text')}
          </div>
          <div className="note-tool-group">
            {tool('Bulleted list', 'insertUnorderedList', undefined, '• List')}
            {tool('Numbered list', 'insertOrderedList', undefined, '1. List')}
          </div>
          <div className="note-tool-group">
            <label className="note-colour" title="Text colour">
              <span>A</span>
              <input
                type="color"
                aria-label="Text colour"
                defaultValue={colors.ink}
                onMouseDown={(event) => event.stopPropagation()}
                onChange={(event) => exec('foreColor', event.target.value)}
              />
            </label>
            <label className="note-colour note-highlight" title="Highlight colour">
              <span>▣</span>
              <input
                type="color"
                aria-label="Highlight colour"
                defaultValue={colors.warnSoft}
                onChange={(event) => exec('hiliteColor', event.target.value)}
              />
            </label>
            {tool('Clear formatting', 'removeFormat', undefined, 'Clear')}
          </div>
          <div className="note-tool-group">
            <button
              type="button"
              className="note-tool"
              onClick={() => fileRef.current?.click()}
              title="Insert a picture"
            >
              Image
            </button>
            <input
              ref={fileRef}
              type="file"
              accept={NOTE_IMAGE_TYPES.join(',')}
              className="visually-hidden"
              onChange={(event) => {
                insertImage(event.target.files?.[0]);
                event.target.value = '';
              }}
            />
          </div>
          <div className="note-tool-group note-zoom">
            <button
              type="button"
              className="note-tool"
              aria-label="Zoom note out"
              onClick={() => changeZoom(1 / 1.15)}
            >
              −
            </button>
            <span className="note-zoom-level" aria-live="polite">
              {Math.round(zoom * 100)}%
            </span>
            <button
              type="button"
              className="note-tool"
              aria-label="Zoom note in"
              onClick={() => changeZoom(1.15)}
            >
              +
            </button>
            <button
              type="button"
              className="note-tool"
              aria-label="Reset note zoom"
              onClick={() => setZoom(1)}
            >
              Reset
            </button>
          </div>
        </div>

        <div className="notebook-scroll" ref={scrollRef}>
          <div
            ref={editorRef}
            className="notebook-editor"
            contentEditable
            suppressContentEditableWarning
            role="textbox"
            aria-multiline="true"
            aria-label={`Notes for ${chartTitle || 'this chart'}`}
            data-placeholder="Write anything about this chart — assumptions, family history, questions, pictures…"
            style={{ zoom }}
            onInput={scheduleSync}
            onBlur={sync}
            onPaste={onPaste}
            onDrop={onDrop}
          />
        </div>

        <footer className="notebook-foot">
          <span role={imageError || saveError || storageError ? 'alert' : undefined}>
            {imageError ||
              saveError ||
              (storageError
                ? 'Not saved: this browser refused the last write. Free up space or allow site data, then keep the note smaller.'
                : 'Changes save automatically. Ctrl + wheel zooms the note.')}
          </span>
          <span className="notebook-count">
            {countGraphemes(html.replace(/<[^>]*>/g, '').trim())} characters
          </span>
        </footer>
      </section>
    </div>
  );
}
