// The core and the server keep 16 bits of an author. A larger number would be
// cut to one that is somebody else's.
export function authorId(id) {
  if (Number.isInteger(id) && id >= 0 && id <= 65535) return id;
  throw new RangeError(`treapwriter: an author is a whole number from 1 to 65535, not ${JSON.stringify(id) ?? id}`);
}
