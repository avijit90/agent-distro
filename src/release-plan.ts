/** Compare immutable package refs before any publication. Existing tags never move. */
export function planTags(desired: Record<string, string>, existing: Record<string, string>) {
  const create: { ref: string; commit: string }[] = [];
  const unchanged: { ref: string; commit: string }[] = [];
  for (const [ref, commit] of Object.entries(desired).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)) {
    if (!/^refs\/tags\/package\/(?:[0-9a-f]+\/){3}[0-9a-f]{40}\/(?:claude-code|codex|opencode|pi)\/[0-9a-f]{40}$/.test(ref) || !/^[0-9a-f]{40}$/.test(commit)) throw new Error(`invalid proposed release ref: ${ref}`);
    const current = existing[ref];
    if (current && current !== commit) throw new Error(`release tag conflict: ${ref} points to ${current}, expected ${commit}`);
    (current ? unchanged : create).push({ ref, commit });
  }
  return { create, unchanged };
}
