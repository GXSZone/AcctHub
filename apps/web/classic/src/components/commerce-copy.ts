import t2 from '../../../i18n/en';
import t3 from '../../../i18n/ja';
import t4 from '../../../i18n/ko';
import t0 from '../../../i18n/zh-CN';
import t1 from '../../../i18n/zh-TW';
import { issue } from '../../../shop';
export const dictionary = { 'zh-CN': t0, 'zh-TW': t1, en: t2, ja: t3, ko: t4 };

export function checkoutIssue(error: unknown, locale: keyof typeof dictionary, fallback: string) {
  const code = error instanceof Error ? issue(error) : 'INTERNAL';
  return code === 'INTERNAL' || code === 'UNAVAILABLE' ? fallback : dictionary[locale][code];
}
