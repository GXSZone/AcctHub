(() => {
  try {
    const saved = localStorage.getItem('color-scheme');
    const meta = document.querySelector('meta[name="color-scheme"]');
    if (meta) {
      meta.setAttribute('content', saved === 'light' || saved === 'dark' ? saved : 'light dark');
    }
    const savedLang = localStorage.getItem('accthub_lang');
    if (savedLang && ['zh-CN', 'zh-TW', 'en', 'ja', 'ko'].includes(savedLang)) {
      document.documentElement.lang = savedLang;
    }
  } catch {
    // 存储不可用时保留页面的默认配色与语言。
  }
  // 弱网优先下载页面和样式。只有明确报告充足带宽时才并行预载首页字体。
  const network = navigator.connection;
  if (network?.saveData) return;
  if (location.pathname === '/' && network?.effectiveType === '4g' && network.downlink >= 5) {
    for (const hint of document.querySelectorAll('meta[name="acct-font"]')) {
      if (!/^\/assets\/[\w.-]+\.woff2$/.test(hint.content)) continue;
      const font = document.createElement('link');
      font.rel = 'preload';
      font.as = 'font';
      font.type = 'font/woff2';
      font.crossOrigin = 'anonymous';
      font.fetchPriority = 'low';
      font.href = hint.content;
      document.head.append(font);
    }
  }
  const segment = location.pathname.split('/')[1];
  if (!/^[a-z0-9]+$/.test(segment)) return;
  const href = document.querySelector(`meta[name="acct-route-${segment}"]`)?.content;
  if (!href || !/^\/assets\/[\w.-]+\.js$/.test(href)) return;
  const link = document.createElement('link');
  link.rel = 'modulepreload';
  link.crossOrigin = 'anonymous';
  link.href = href;
  document.head.append(link);
})();
