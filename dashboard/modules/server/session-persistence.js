// Persistence calls that also schedule a session snapshot write.
import { markSessionEnded, upsertSessionContext } from '../../persistence.js';
import { scheduleSnapshotWrite } from '../session-snapshot.js';

const _baseUpsertSessionContext = upsertSessionContext;
export async function upsertSessionContextWithSnapshot(session, log) {
  try {
    await _baseUpsertSessionContext(session, log);
  } finally {
    scheduleSnapshotWrite(log);
  }
}
const _baseMarkSessionEnded = markSessionEnded;
export async function markSessionEndedWithSnapshot(sessionId, endedAt, log) {
  try {
    await _baseMarkSessionEnded(sessionId, endedAt, log);
  } finally {
    scheduleSnapshotWrite(log);
  }
}
