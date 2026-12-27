// Chat and camera updates share a text socket. Drop transient messages
// first and leave room for the next director update on slow connections.
export const STATE_LIMIT = 2 * 1024 * 1024;
const CHAT_LIMIT = 256 * 1024;

export function deliver(viewer, raw, limit = CHAT_LIMIT) {
  if (viewer.readyState !== 1 || viewer.bufferedAmount >= limit) return false;
  try {
    viewer.send(raw);
    return true;
  } catch {
    try {
      viewer.terminate?.();
    } catch {
      // The viewer may have finished closing during the write.
    }
    return false;
  }
}
