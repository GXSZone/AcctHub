import { openConfirm } from './classic/src/components/ConfirmDialog';

const titles: Record<string, string> = {
  'zh-CN': '确认操作',
  'zh-TW': '確認操作',
  en: 'Confirm action',
  ja: '操作を確認',
  ko: '작업 확인',
};
export function askDecision(message: string): Promise<boolean> {
  const [description, ...lines] = message.split('\n');
  return openConfirm({
    title: titles[document.documentElement.lang] ?? titles.en,
    description,
    detail: lines.join('\n') || undefined,
  });
}
export function formError(form: HTMLFormElement, message: string) {
  const error = form.querySelector('[data-form-error]') ?? document.createElement('p');
  error.setAttribute('role', 'alert');
  error.setAttribute('data-form-error', '');
  error.textContent = message;
  form.append(error);
  form.addEventListener('input', () => error.remove(), { once: true });
}
