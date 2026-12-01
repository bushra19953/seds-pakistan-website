// In-flight coalescing for GET /api/admin/hierarchy/users.
//
// The hierarchy page mounts two consumers of the same endpoint at the
// same moment — the chapter canvas and the role-clusters overview
// (which always reads chapterId=all, the canvas's default chapter) —
// so every page open used to run the route's full users +
// relationships + roles + contacts assembly twice, back to back.
//
// This helper shares ONE network call between simultaneous callers
// for the same chapter. Only in-flight requests are shared: once a
// call settles, the next caller fetches fresh, so post-mutation
// refetches (add person, depart, relationship edits, manual refresh)
// are completely unaffected. The resolved value is the parsed body
// plus the HTTP status; callers keep their own error-message handling,
// byte-identical to their previous direct fetch.

interface HierarchyUsersResult {
  status: number;
  body: any;
}

const inFlight = new Map<string, Promise<HierarchyUsersResult>>();

export function fetchHierarchyUsers(
  chapterId: string,
  token: string,
): Promise<HierarchyUsersResult> {
  const existing = inFlight.get(chapterId);
  if (existing) return existing;

  const promise = (async () => {
    const res = await fetch(
      `/api/admin/hierarchy/users?chapterId=${encodeURIComponent(chapterId)}`,
      { headers: { Authorization: `Bearer ${token}` } },
    );
    const body = await res.json().catch(() => ({}));
    return { status: res.status, body };
  })();

  inFlight.set(chapterId, promise);
  const clear = () => {
    if (inFlight.get(chapterId) === promise) inFlight.delete(chapterId);
  };
  promise.then(clear, clear);
  return promise;
}
