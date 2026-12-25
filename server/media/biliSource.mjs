export function allowedSource(raw) {
  try {
    const u = new URL(raw);
    return (
      ['https:', 'http:'].includes(u.protocol) &&
      !u.port &&
      !u.username &&
      !u.password &&
      /(^|\.)(bilivideo\.(com|cn)|bilibili\.com|hdslb\.com|biliimg\.com|acgvideo\.com|bilivideo\.net|mcdn\.bilivideo\.cn)$/.test(
        u.hostname,
      )
    );
  } catch {
    return false;
  }
}
