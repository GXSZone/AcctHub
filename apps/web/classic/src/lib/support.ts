import type { SupportLinkItem, SupportMediaItem } from '../types';

export function parseSupportMedia(raw?: string | null): SupportMediaItem[] {
  if (!raw) return [];
  try {
    const arr: unknown = JSON.parse(raw);
    if (!Array.isArray(arr)) return [];
    return arr
      .map((x) => {
        const item = (x && typeof x === 'object' ? x : {}) as Record<string, unknown>;
        return { title: String(item.title || ''), url: String(item.url || '').trim() };
      })
      .filter(
        (x) =>
          x.url &&
          (/^https?:\/\//i.test(x.url) || /^data:image\/(png|jpeg|jpg|webp|gif);base64,/i.test(x.url))
      );
  } catch {
    return [];
  }
}

export function parseSupportLinks(raw?: string | null, defaultLabel = 'Contact Support'): SupportLinkItem[] {
  if (!raw) return [];
  try {
    const arr: unknown = JSON.parse(raw);
    if (!Array.isArray(arr)) return [];
    return arr
      .map((x) => {
        const item = (x && typeof x === 'object' ? x : {}) as Record<string, unknown>;
        return {
          label: String(item.label || '').trim() || defaultLabel,
          url: String(item.url || '').trim(),
        };
      })
      .filter((x) => x.url && /^https?:\/\//i.test(x.url));
  } catch {
    return [];
  }
}
