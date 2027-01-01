/** Branch-safe slug: lowercase, [a-z0-9-], at most 40 chars, plus a session id fragment so titles never collide. */
export function runnerBranchName(sessionId: string, title?: string | null): string {
  const idPart = sessionId.replace(/[^a-zA-Z0-9]/g, '').slice(0, 8).toLowerCase() || 'session';
  const titlePart = (title ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40)
    .replace(/-+$/g, '');
  const generic = !titlePart || /^(untitled|untitled-session|new-session|meta-task)$/.test(titlePart);
  return `runner/${generic ? idPart : `${titlePart}-${idPart}`}`;
}
