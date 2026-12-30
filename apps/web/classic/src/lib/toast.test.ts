import { afterEach, expect, it, vi } from 'vitest';
import { dismissToast, pauseToast, pushToast, subscribeToasts, type ToastItem } from './toast';

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});
it('阅读提示时暂停计时，恢复后仍有时间操作，已关闭的提示不会重新出现', () => {
  vi.useFakeTimers();
  vi.stubGlobal('window', {});
  let visible: ToastItem[] = [];
  const stop = subscribeToasts((items) => {
    visible = items;
  });
  try {
    pushToast('测试', 'info', { durationMs: 3000 });
    const id = visible[0].id;
    vi.advanceTimersByTime(2800);
    pauseToast(id, true);
    vi.advanceTimersByTime(6000);
    expect(visible).toHaveLength(1);
    pauseToast(id, false);
    vi.advanceTimersByTime(999);
    expect(visible).toHaveLength(1);
    vi.advanceTimersByTime(1);
    expect(visible).toHaveLength(0);
    pushToast('消息');
    const next = visible[0].id;
    pauseToast(next, true);
    dismissToast(next);
    pauseToast(next, false);
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    for (const item of visible) dismissToast(item.id);
    stop();
  }
});
