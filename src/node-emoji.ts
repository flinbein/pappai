import {emojiGroups} from './node-emoji-data.ts';

const canonicalIcons = new Map<string,string>();
for (const group of emojiGroups.trim().split('\n')) {
  const [canonical, ...aliases] = group.split(' ');
  canonicalIcons.set(canonical,canonical);
  for (const alias of aliases) canonicalIcons.set(alias,canonical);
}

export function normalizeNodeIcon(icon: string | null): string | null {
  if (icon === null) return null;
  const canonical = canonicalIcons.get(icon.trim());
  if (!canonical) throw Error('Enter a single Unicode emoji.');
  return canonical;
}
