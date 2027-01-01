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
})();
