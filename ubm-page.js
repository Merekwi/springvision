(() => {
  'use strict';
  const themeToggle = document.getElementById('themeToggle');
  const themeColorMeta = document.querySelector('meta[name="theme-color"]');

  const applyTheme = (theme, persist = true) => {
    const dark = theme === 'dark';
    document.documentElement.dataset.theme = dark ? 'dark' : 'spring';
    if (themeToggle) {
      themeToggle.setAttribute('aria-pressed', String(dark));
      themeToggle.setAttribute('aria-label', dark ? 'Включить весеннюю тему' : 'Включить тёмную тему');
      themeToggle.title = dark ? 'Переключить на весеннюю тему' : 'Переключить на тёмную тему';
      const icon = themeToggle.querySelector('.theme-toggle-icon');
      const label = themeToggle.querySelector('.theme-toggle-label');
      if (icon) icon.textContent = dark ? '☀' : '☾';
      if (label) label.textContent = dark ? 'Весенняя тема' : 'Тёмная тема';
    }
    themeColorMeta?.setAttribute('content', dark ? '#18241e' : '#bacdb8');
    try {
      const telegramApp = window.Telegram?.WebApp;
      telegramApp?.setHeaderColor?.(dark ? '#18241e' : '#bacdb8');
      telegramApp?.setBackgroundColor?.(dark ? '#18241e' : '#bacdb8');
    } catch (_) {}
    if (persist) {
      try { localStorage.setItem('springvision-theme', dark ? 'dark' : 'spring'); } catch (_) {}
    }
  };

  let savedTheme = 'spring';
  try { savedTheme = localStorage.getItem('springvision-theme') === 'dark' ? 'dark' : 'spring'; } catch (_) {}
  applyTheme(savedTheme, false);
  themeToggle?.addEventListener('click', () => {
    applyTheme(document.documentElement.dataset.theme === 'dark' ? 'spring' : 'dark');
  });

  const root = document.getElementById('ubmEntries');
  const count = document.getElementById('ubmEntriesCount');
  const progress = document.getElementById('ubmEntriesProgress');

  const renderEntries = (entries = []) => {
    const bySlot = new Map((Array.isArray(entries) ? entries : []).map(entry => [Number(entry.slot), entry]));
    if (count) count.textContent = bySlot.size + ' из 5 опубликовано';
    if (progress) progress.style.width = Math.min(100, bySlot.size / 5 * 100) + '%';
    if (!root) return;
    root.replaceChildren();

    for (let slot = 1; slot <= 5; slot++) {
      const entry = bySlot.get(slot);
      const card = document.createElement('article');
      card.className = 'ubm-entry-card' + (entry ? ' is-filled' : ' is-empty');
      const number = document.createElement('span');
      number.className = 'ubm-entry-number';
      number.textContent = 'ЗАЯВКА ' + String(slot).padStart(2, '0');
      card.append(number);

      if (!entry) {
        const title = document.createElement('strong');
        title.textContent = 'Заявка готовится';
        const note = document.createElement('small');
        note.textContent = 'Делегация добавит её сюда';
        card.append(title, note);
      } else {
        const artist = document.createElement('strong');
        artist.textContent = entry.artist || 'Исполнитель';
        const song = document.createElement('span');
        song.className = 'ubm-entry-song';
        song.textContent = entry.song_title || 'Название песни';
        card.append(artist, song);
        try {
          const url = new URL(entry.performance_url);
          if (url.protocol === 'https:') {
            const link = document.createElement('a');
            link.className = 'ubm-entry-link';
            link.href = url.href;
            link.target = '_blank';
            link.rel = 'noopener noreferrer';
            link.textContent = 'Слушать заявку ↗';
            card.append(link);
          }
        } catch (_) {}
      }
      root.append(card);
    }
  };

  const loadEntries = async () => {
    if (!window.SpringVisionAPI?.configured()) {
      if (count) count.textContent = 'Список пока недоступен';
      return;
    }
    try {
      const result = await window.SpringVisionAPI.request('public_ubm_entries');
      renderEntries(result.entries || []);
    } catch (error) {
      if (count) count.textContent = 'Не удалось загрузить заявки';
      console.warn('Could not load UBM delegation entries:', error);
    }
  };

  loadEntries();
})();
