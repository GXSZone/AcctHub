import { type FocusEvent, useEffect, useState } from 'react';

// 鼠标离开时，键盘焦点可能仍在公告内。两个条件都解除才允许轮播。
export function useNoticeRotation(count: number, marquee = false) {
  const [index, setIndex] = useState(0);
  const [hover, setHover] = useState(false);
  const [focus, setFocus] = useState(false);
  const [stopped, setStopped] = useState(false);
  const paused = hover || focus || stopped;
  useEffect(() => {
    if (count < 2 || paused || marquee) return;
    const motion = window.matchMedia('(prefers-reduced-motion: reduce)');
    let timer: number | undefined;
    function sync() {
      window.clearInterval(timer);
      if (!document.hidden && !motion.matches)
        timer = window.setInterval(() => setIndex((prev) => (prev + 1) % count), 4200);
    }
    sync();
    motion.addEventListener('change', sync);
    document.addEventListener('visibilitychange', sync);
    return () => {
      window.clearInterval(timer);
      motion.removeEventListener('change', sync);
      document.removeEventListener('visibilitychange', sync);
    };
  }, [count, paused, marquee]);
  useEffect(() => {
    if (index >= count) setIndex(0);
  }, [index, count]);
  return {
    index: index < count ? index : 0,
    setIndex,
    stopped,
    toggle: () => setStopped((v) => !v),
    events: {
      onMouseEnter: () => setHover(true),
      onMouseLeave: () => setHover(false),
      onFocusCapture: () => setFocus(true),
      onBlurCapture: (e: FocusEvent<HTMLElement>) => {
        if (!e.currentTarget.contains(e.relatedTarget)) setFocus(false);
      },
    },
  };
}
