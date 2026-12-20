// Node icons: a single Unicode emoji, stored in its fully qualified form.
import { emojiGroups } from './icon-data.ts';
import { PappaiError } from './protocol.ts';

const canonicalIcons = new Map<string, string>();
for (const group of emojiGroups.trim().split('\n')) {
  const [canonical, ...aliases] = group.split(' ');
  canonicalIcons.set(canonical, canonical);
  for (const alias of aliases) canonicalIcons.set(alias, canonical);
}

export function normalizeIcon(icon: string | null): string | null {
  if (icon === null) return null;
  const canonical = canonicalIcons.get(icon.trim());
  if (!canonical) throw new PappaiError('pappai.invalid_input', 'Enter a single Unicode emoji.', {path: '/icon'});
  return canonical;
}
