export function httpError(status, message) {
  const err = new Error(message);
  err.status = status;
  return err;
}

export const clamp = (n, lo, hi) => Math.min(hi, Math.max(lo, n));

export function trimToSentence(text = '', max = 600) {
  const t = text.replace(/\s+/g, ' ').trim();
  if (t.length <= max) return t;
  const cut = t.slice(0, max);
  const end = Math.max(cut.lastIndexOf('. '), cut.lastIndexOf('! '), cut.lastIndexOf('? '));
  return (end > 200 ? cut.slice(0, end + 1) : cut.trimEnd() + '…');
}
