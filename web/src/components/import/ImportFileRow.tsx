/**
 * The file input shared by the source and mapping steps: one control, so the
 * two steps cannot drift on accept types, busy state or the shown file name.
 */
import type { ChangeEvent, RefObject } from 'react';

interface Props {
  fileRef: RefObject<HTMLInputElement | null>;
  accept: string;
  busy: boolean;
  hasSource: boolean;
  fileName: string;
  onFile: (file: File | undefined) => void;
}

export function ImportFileRow({ fileRef, accept, busy, hasSource, fileName, onFile }: Props) {
  const changed = (event: ChangeEvent<HTMLInputElement>) => {
    void onFile(event.target.files?.[0]);
    event.target.value = '';
  };
  return (
    <div className="gx-file-row">
      <label htmlFor="gx-import-file">Genotype file</label>
      <input
        ref={fileRef}
        id="gx-import-file"
        type="file"
        accept={accept}
        className="gx-file"
        onChange={changed}
        disabled={busy}
      />
      {busy && <span className="gx-file-name">Reading…</span>}
      {!busy && hasSource && fileName && <span className="gx-file-name">{fileName}</span>}
    </div>
  );
}
