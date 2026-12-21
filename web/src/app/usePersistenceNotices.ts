import { useState } from 'react';
import {
  anyPersistFailed,
  NO_PERSIST_FAILURES,
  recordPersist,
  type PersistFailures,
  type PersistTarget,
} from '../utils/persist';

/**
 * The two persistence warnings: the dismissible "storage refused" banner and
 * the non-dismissible record of which automatic writes are failing.
 *
 * Kept apart deliberately: the banner can be dismissed, the failure flags
 * clear only when a write actually succeeds again (the notebook reads them).
 */
export function usePersistenceNotices() {
  /**
   * A refused localStorage write. One notice, kept until dismissed: every
   * keystroke would fail while storage is full, and a toast per edit would be
   * noise rather than a warning.
   */
  const [storageNotice, setStorageNotice] = useState<'hidden' | 'shown' | 'dismissed'>('hidden');
  /**
   * Whether the automatic writes are currently failing, kept apart from the
   * banner above. The banner can be dismissed; this cannot, until a write
   * actually succeeds again. The notebook reads this, not the banner.
   */
  const [persistFailures, setPersistFailures] = useState<PersistFailures>(NO_PERSIST_FAILURES);
  const storageFailed = anyPersistFailed(persistFailures);

  /** Record whether a write to `target` landed. */
  const record = (target: PersistTarget, stored: boolean) => {
    setPersistFailures((current) => recordPersist(current, target, stored));
  };
  /** Show the storage banner unless the user already dismissed it. */
  const showStorageNotice = () => {
    setStorageNotice((current) => (current === 'dismissed' ? current : 'shown'));
  };

  return {
    storageNotice,
    setStorageNotice,
    persistFailures,
    setPersistFailures,
    storageFailed,
    record,
    showStorageNotice,
  };
}
