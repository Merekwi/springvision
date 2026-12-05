(() => {
  'use strict';

  const $ = (selector, root = document) => root.querySelector(selector);
  const themeToggle = $('#themeToggle');
  const themeColorMeta = $('meta[name="theme-color"]');

  const applyTheme = (theme, persist = true) => {
    const dark = theme === 'dark';
    document.documentElement.dataset.theme = dark ? 'dark' : 'spring';
    if (themeToggle) {
      themeToggle.setAttribute('aria-pressed', String(dark));
      themeToggle.setAttribute('aria-label', dark ? 'Включить весеннюю тему' : 'Включить тёмную тему');
      themeToggle.title = dark ? 'Переключить на весеннюю тему' : 'Переключить на тёмную тему';
      const icon = $('.theme-toggle-icon', themeToggle);
      const label = $('.theme-toggle-label', themeToggle);
      if (icon) icon.textContent = dark ? '☀' : '☾';
      if (label) label.textContent = dark ? 'Весенняя тема' : 'Тёмная тема';
    }
    themeColorMeta?.setAttribute('content', dark ? '#17211b' : '#e6eee4');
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

  const state = { public: null, admin: null, busy: false, refreshing: false, adminLoading: false };
  const statusNames = {
    preparing: 'Подготовка отбора',
    registration: 'Приём заявок',
    shortlisting: 'Модерация и выбор финалистов',
    voting: 'Телеголосование',
    results: 'Подведение итогов',
    extra_round: 'Дополнительный тур',
    completed: 'Отбор завершён'
  };
  const entryStatusNames = {
    pending: 'На проверке',
    approved: 'Одобрена',
    rejected: 'Отклонена',
    finalist: 'Финалист',
    eliminated: 'Не прошла в финал',
    winner: 'Победитель'
  };

  const setFeedback = (id, message, type) => {
    const node = document.getElementById(id);
    if (!node) return;
    node.textContent = message || '';
    node.classList.toggle('is-error', type === 'error');
    node.classList.toggle('is-success', type === 'success');
  };
  const setBusy = (button, busy, busyText) => {
    if (!button) return;
    if (busy) {
      button.dataset.originalText = button.textContent;
      button.disabled = true;
      button.setAttribute('aria-busy', 'true');
      if (busyText) button.textContent = busyText;
    } else {
      button.disabled = false;
      button.removeAttribute('aria-busy');
      if (button.dataset.originalText) {
        button.textContent = button.dataset.originalText;
        delete button.dataset.originalText;
      }
      if (button.closest('#ubmAdminPanel') && state.admin) renderAdminControls(state.admin);
    }
  };
  const api = async (action, payload = {}) => {
    if (!window.SpringVisionAPI?.configured()) throw new Error('Сервис UBM не настроен.');
    return window.SpringVisionAPI.request(action, payload);
  };
  const emptyState = (text) => {
    const node = document.createElement('div');
    node.className = 'ubm-empty-state';
    node.textContent = text;
    return node;
  };
  const makeTag = (status) => {
    const node = document.createElement('span');
    node.className = 'ubm-status-tag is-' + String(status || 'pending');
    node.textContent = entryStatusNames[status] || status || 'Статус неизвестен';
    return node;
  };
  const makeEntryCopy = (entry, includeType = true) => {
    const copy = document.createElement('div');
    copy.className = 'ubm-candidate-copy';
    const name = document.createElement('strong');
    name.textContent = entry.artist || 'Исполнитель не указан';
    const song = document.createElement('small');
    song.textContent = entry.song_title || 'Название песни не указано';
    copy.append(name, song);
    if (includeType) {
      const type = document.createElement('span');
      type.className = 'ubm-entry-type';
      type.textContent = entry.entry_type === 'delegation' ? 'Делегация SpringVision' : 'Заявка участника';
      copy.append(type);
    }
    if (entry.performance_url) {
      try {
        const url = new URL(entry.performance_url);
        if (url.protocol === 'https:') {
          const link = document.createElement('a');
          link.href = url.href;
          link.target = '_blank';
          link.rel = 'noopener noreferrer';
          link.textContent = 'Открыть песню ↗';
          link.className = 'ubm-entry-link';
          copy.append(link);
        }
      } catch (_) {}
    }
    return copy;
  };
  const makeEntryMedia = (entry) => {
    const media = document.createElement('div');
    media.className = 'ubm-entry-media';
    let hasMedia = false;
    if (entry.performer_photo_url) {
      try {
        const url = new URL(entry.performer_photo_url);
        if (url.protocol === 'https:') {
          const link = document.createElement('a');
          link.href = url.href;
          link.target = '_blank';
          link.rel = 'noopener noreferrer';
          link.setAttribute('aria-label', 'Открыть фото исполнителя');
          const image = document.createElement('img');
          image.src = url.href;
          image.alt = 'Фото исполнителя ' + (entry.artist || '');
          image.loading = 'lazy';
          image.className = 'ubm-entry-photo';
          link.append(image);
          media.append(link);
          hasMedia = true;
        }
      } catch (_) {}
    }
    if (entry.recap_url) {
      try {
        const url = new URL(entry.recap_url);
        if (url.protocol === 'https:') {
          const link = document.createElement('a');
          link.href = url.href;
          link.target = '_blank';
          link.rel = 'noopener noreferrer';
          link.className = 'ubm-media-link';
          link.textContent = 'Смотреть рекап ↗';
          media.append(link);
          hasMedia = true;
        }
      } catch (_) {}
    }
    return hasMedia ? media : null;
  };
  const renderResults = (root, standings) => {
    if (!root) return;
    root.replaceChildren();
    if (!Array.isArray(standings) || !standings.length) {
      root.append(emptyState('Результаты появятся после закрытия голосования.'));
      return;
    }
    standings.forEach((entry, index) => {
      const row = document.createElement('article');
      row.className = 'ubm-result-row';
      const rank = document.createElement('span');
      rank.className = 'ubm-result-rank';
      rank.textContent = String(index + 1);
      const copy = makeEntryCopy(entry, false);
      copy.className = 'ubm-result-copy';
      const type = document.createElement('small');
      type.textContent = entry.entry_type === 'delegation' ? 'Делегация SpringVision' : 'Заявка участника';
      copy.append(type);
      const points = document.createElement('strong');
      points.className = 'ubm-result-points';
      points.textContent = String(entry.points || 0) + ' б.';
      row.append(rank, copy, points);
      root.append(row);
    });
  };

  const renderMyEntries = (entries) => {
    const section = $('#ubmMyApplications');
    const root = $('#ubmMyApplicationsList');
    if (!section || !root) return;
    root.replaceChildren();
    const rows = Array.isArray(entries) ? entries : [];
    section.hidden = rows.length === 0;
    $('#ubmMyApplicationsCount').textContent = rows.length + ' из 3';
    if (!rows.length) return;
    rows.forEach((entry) => {
      const card = document.createElement('article');
      card.className = 'ubm-admin-application';
      const media = makeEntryMedia(entry);
      if (media) card.append(media);
      card.append(makeEntryCopy(entry, false), makeTag(entry.status));
      if (entry.moderation_comment) {
        const comment = document.createElement('small');
        comment.className = 'ubm-admin-help';
        comment.textContent = 'Комментарий организаторов: ' + entry.moderation_comment;
        card.append(comment);
      }
      root.append(card);
    });
  };

  const renderCandidates = (entries) => {
    const root = $('#ubmCandidateList');
    const count = $('#ubmCandidateCount');
    if (!root) return;
    root.replaceChildren();
    const visible = (entries || []).filter(entry =>
      entry.entry_type === 'community' && ['approved', 'finalist', 'winner', 'eliminated'].includes(entry.status)
    );
    if (count) count.textContent = visible.length + ' заявок';
    if (!visible.length) {
      root.append(emptyState('После проверки организаторами здесь появятся опубликованные заявки.'));
      return;
    }
    visible.forEach(entry => {
      const card = document.createElement('article');
      card.className = 'ubm-candidate-card';
      const media = makeEntryMedia(entry);
      if (media) card.append(media);
      card.append(makeEntryCopy(entry), makeTag(entry.status));
      root.append(card);
    });
  };

  const renderVote = (data) => {
    const section = $('#ubmVotingSection');
    const settings = data.settings || {};
    const candidates = (data.entries || []).filter(entry => entry.status === 'finalist');
    if (!section) return;
    section.hidden = !settings.voting_open;
    if (!settings.voting_open) return;
    $('#ubmVotingRound').textContent = Number(settings.current_round) > 1
      ? 'ДОП. ТУР ' + String(settings.current_round)
      : 'ВТОРОЙ ТУР';
    $('#ubmVotingTitle').textContent = Number(settings.current_round) > 1
      ? 'Дополнительный тур'
      : 'Поддержи участников второго тура';
    const root = $('#ubmVoteCandidates');
    root.replaceChildren();
    if (!candidates.length) {
      root.append(emptyState('Список финалистов пока недоступен.'));
      $('#ubmVoteSubmit').disabled = true;
      return;
    }
    candidates.forEach(entry => {
      const row = document.createElement('article');
      row.className = 'ubm-vote-row';
      const copy = makeEntryCopy(entry, false);
      copy.className = 'ubm-vote-copy';
      const input = document.createElement('input');
      input.className = 'ubm-vote-input';
      input.type = 'number';
      input.min = '0';
      input.max = '20';
      input.step = '1';
      input.value = '0';
      input.inputMode = 'numeric';
      input.setAttribute('aria-label', 'Баллы для ' + entry.artist + ' — ' + entry.song_title);
      input.dataset.entryId = entry.id;
      input.disabled = Boolean(data.alreadyVoted);
      input.addEventListener('input', updateVoteMeter);
      const media = makeEntryMedia(entry);
      if (media) row.append(media);
      row.append(copy, input);
      root.append(row);
    });
    if (data.alreadyVoted) {
      $('#ubmVoteHint').textContent = 'Твой голос в этом туре уже принят.';
      $('#ubmVoteSubmit').hidden = true;
      setFeedback('ubmVoteFeedback', 'Повторно проголосовать в этом туре нельзя.', 'success');
    } else {
      $('#ubmVoteSubmit').hidden = false;
      $('#ubmVoteHint').textContent = 'Выбери минимум три заявки. Максимум 20 баллов на одну.';
      setFeedback('ubmVoteFeedback', '', '');
      updateVoteMeter();
    }
  };

  const updateVoteMeter = () => {
    const inputs = [...document.querySelectorAll('#ubmVoteCandidates .ubm-vote-input')];
    let sum = 0;
    let used = 0;
    let valid = true;
    inputs.forEach(input => {
      const raw = input.value.trim();
      const value = raw === '' ? 0 : Number(raw);
      if (!Number.isInteger(value) || value < 0 || value > 20) valid = false;
      if (value > 0) used += 1;
      sum += Number.isFinite(value) ? value : 0;
      if (value > 20) input.setCustomValidity('Максимум 20 баллов на одну заявку.');
      else input.setCustomValidity('');
    });
    $('#ubmVoteTotal').textContent = String(sum);
    $('#ubmVoteMeterBar').style.width = Math.min(100, sum / 50 * 100) + '%';
    const exact = sum === 50 && used >= 3 && valid;
    $('#ubmVoteSubmit').disabled = !exact || state.busy;
    if (exact) $('#ubmVoteHint').textContent = 'Все 50 баллов распределены. Голос можно отправить.';
    else if (sum > 50) $('#ubmVoteHint').textContent = 'Убери ' + (sum - 50) + ' лишних баллов.';
    else $('#ubmVoteHint').textContent = 'Осталось распределить ' + (50 - sum) + ' баллов · минимум 3 заявки.';
  };

  const renderPublic = (data) => {
    state.public = data;
    const settings = data.settings || {};
    const open = Boolean(settings.applications_open);
    const status = $('#ubmApplicationStatus');
    if (status) status.textContent = open ? 'Приём заявок открыт' : (statusNames[settings.stage] || 'Приём закрыт');
    $('#ubmApplicationCard').hidden = !open || Number(data.myEntryCount || 0) >= 3;
    $('#ubmApplicationClosed').hidden = open && Number(data.myEntryCount || 0) < 3;
    $('#ubmApplicationQuota').textContent = 'Отправлено: ' + Number(data.myEntryCount || 0) + ' из 3';
    if (open && Number(data.myEntryCount || 0) >= 3) {
      $('#ubmApplicationClosed').textContent = 'Ты уже использовал все три заявки. Осталось дождаться решения организаторов.';
    } else {
      $('#ubmApplicationClosed').textContent = open ? '' : 'Приём заявок пока закрыт. Организаторы сообщат об открытии отдельно.';
    }
    renderMyEntries(data.myEntries || []);
    renderCandidates(data.entries || []);
    renderVote(data);
    const resultSection = $('#ubmResultsSection');
    resultSection.hidden = !settings.results_published || !Array.isArray(data.standings);
    if (!resultSection.hidden) {
      $('#ubmResultsRound').textContent = Number(settings.current_round) > 1
        ? 'ДОП. ТУР ' + String(settings.current_round)
        : 'ВТОРОЙ ТУР';
      $('#ubmResultsCaption').textContent = settings.stage === 'completed'
        ? 'Победитель отбора опубликован организаторами.'
        : 'Опубликованы результаты текущего тура.';
      renderResults($('#ubmPublicResults'), data.standings);
    }
    $('#ubmAdminPanel').hidden = !data.isAdmin;
    if (data.isAdmin) loadAdmin().catch(error => setFeedback('ubmAdminMargin', error.message, 'error'));
  };

  const loadPublic = async () => {
    try {
      const data = await api('ubm_public_state');
      renderPublic(data);
      if (location.hash === '#admin' && data.isAdmin) {
        setTimeout(() => $('#ubmAdminPanel')?.scrollIntoView({ behavior: 'smooth', block: 'start' }), 100);
      }
      return data;
    } catch (error) {
      $('#ubmApplicationStatus').textContent = 'Не удалось подключиться';
      $('#ubmApplicationCard').hidden = true;
      $('#ubmApplicationClosed').hidden = false;
      $('#ubmApplicationClosed').textContent = error.message || 'Открой мини-приложение через Telegram и обнови страницу.';
      throw error;
    }
  };

  const renderAdminApplications = (entries) => {
    const root = $('#ubmAdminApplications');
    if (!root) return;
    root.replaceChildren();
    const rows = Array.isArray(entries) ? entries : [];
    $('#ubmAdminApplicationCount').textContent = rows.length + ' заявок';
    if (!rows.length) {
      root.append(emptyState('Пользовательские заявки ещё не поступали.'));
      return;
    }
    rows.forEach(entry => {
      const card = document.createElement('article');
      card.className = 'ubm-admin-application';
      const copy = document.createElement('div');
      copy.className = 'ubm-admin-app-copy';
      const title = document.createElement('strong');
      title.textContent = entry.artist + ' — ' + entry.song_title;
      const owner = document.createElement('small');
      owner.textContent = entry.entry_type === 'delegation'
        ? 'Делегация SpringVision · слот ' + entry.delegation_slot + ' · общие условия отбора'
        : 'Участник: ' + (entry.applicant?.display_name || 'Профиль') + (entry.applicant?.telegram_username ? ' · @' + entry.applicant.telegram_username : '');
      copy.append(title, owner);
      const link = document.createElement('a');
      link.href = entry.performance_url;
      link.target = '_blank';
      link.rel = 'noopener noreferrer';
      link.className = 'ubm-entry-link';
      link.textContent = 'Открыть песню ↗';
      copy.append(link);
      const tools = document.createElement('div');
      tools.className = 'ubm-admin-app-actions';
      const comment = document.createElement('input');
      comment.className = 'ubm-admin-app-comment';
      comment.maxLength = 1000;
      comment.placeholder = 'Комментарий (необязательно)';
      comment.value = entry.moderation_comment || '';
      const stateTag = makeTag(entry.status);
      const media = makeEntryMedia(entry);
      if (media) card.append(media);
      card.append(copy, stateTag);
      if (entry.status === 'pending') {
        const approve = document.createElement('button');
        approve.type = 'button';
        approve.className = 'button button-small';
        approve.textContent = 'Одобрить';
        approve.addEventListener('click', () => reviewEntry(entry.id, 'approved', comment.value, approve));
        const reject = document.createElement('button');
        reject.type = 'button';
        reject.className = 'button button-small button-ghost';
        reject.textContent = 'Отклонить';
        reject.addEventListener('click', () => reviewEntry(entry.id, 'rejected', comment.value, reject));
        tools.append(approve, reject);
        const wrapper = document.createElement('div');
        wrapper.style.width = '100%';
        wrapper.append(comment, tools);
        card.append(wrapper);
      } else {
        const note = document.createElement('small');
        note.className = 'ubm-admin-help';
        note.textContent = entry.entry_type === 'delegation' && entry.status === 'finalist'
          ? 'Одобрена · автоматически допущена во второй тур'
          : entry.moderation_comment || (entry.entry_type === 'delegation' ? 'Заявка делегации' : 'Заявка уже обработана');
        card.append(note);
      }
      root.append(card);
    });
  };

  const renderFinalistChoices = (entries) => {
    const root = $('#ubmAdminFinalistChoices');
    if (!root) return;
    root.replaceChildren();
    const rows = Array.isArray(entries) ? entries : [];
    const automatic = rows.filter(entry => entry.entry_type === 'delegation' && entry.status === 'finalist');
    const eligible = rows.filter(entry =>
      entry.entry_type === 'community' && ['approved', 'finalist', 'eliminated'].includes(entry.status)
    );
    const automaticHeading = document.createElement('div');
    automaticHeading.className = 'ubm-finalist-section-title';
    automaticHeading.textContent = 'Автоматически проходят во второй тур · ' + automatic.length + ' заявок';
    root.append(automaticHeading);
    if (automatic.length) {
      automatic.forEach(entry => {
        const card = document.createElement('div');
        card.className = 'ubm-finalist-choice is-auto-finalist';
        const mark = document.createElement('span');
        mark.className = 'ubm-auto-finalist-mark';
        mark.textContent = '✓';
        const copy = document.createElement('span');
        copy.textContent = entry.artist + ' — ' + entry.song_title + ' · делегация SpringVision';
        card.append(mark, copy);
        root.append(card);
      });
    } else {
      const note = document.createElement('small');
      note.className = 'ubm-admin-help';
      note.textContent = 'Здесь появятся заявки делегации после одобрения организаторами.';
      root.append(note);
    }
    const communityHeading = document.createElement('div');
    communityHeading.className = 'ubm-finalist-section-title';
    communityHeading.textContent = 'Первый тур · выбери 10 пользовательских финалистов';
    root.append(communityHeading);
    if (!eligible.length) {
      root.append(emptyState('Пользовательские заявки появятся здесь после одобрения.'));
      $('#ubmAdminSaveFinalists').disabled = true;
      updateFinalistCount();
      return;
    }
    eligible.forEach(entry => {
      const label = document.createElement('label');
      label.className = 'ubm-finalist-choice';
      const input = document.createElement('input');
      input.type = 'checkbox';
      input.value = entry.id;
      input.checked = entry.status === 'finalist';
      const settings = state.admin?.settings || {};
      input.disabled = Boolean(settings.applications_open || settings.voting_open || Number(settings.current_round) > 0 || settings.stage === 'completed');
      input.addEventListener('change', updateFinalistCount);
      const copy = document.createElement('span');
      copy.textContent = entry.artist + ' — ' + entry.song_title;
      label.append(input, copy);
      root.append(label);
    });
    updateFinalistCount();
  };

  const updateFinalistCount = () => {
    const count = document.querySelectorAll('#ubmAdminFinalistChoices input[type="checkbox"]:checked').length;
    const entries = state.admin?.entries || [];
    const automaticCount = entries.filter(entry => entry.entry_type === 'delegation' && entry.status === 'finalist').length;
    $('#ubmFinalistCount').textContent = count + ' / 10 + ' + automaticCount + ' авто';
    const settings = state.admin?.settings || {};
    const locked = Boolean(settings.applications_open || settings.voting_open || Number(settings.current_round) > 0 || settings.stage === 'completed');
    $('#ubmAdminSaveFinalists').disabled = count !== 10 || state.busy || locked;
  };

  const renderAdminControls = (data) => {
    const settings = data.settings || {};
    const entries = data.entries || [];
    const communityFinalistCount = entries.filter(entry => entry.entry_type === 'community' && entry.status === 'finalist').length;
    const delegationFinalistCount = entries.filter(entry => entry.entry_type === 'delegation' && entry.status === 'finalist').length;
    const pendingDelegationCount = entries.filter(entry => entry.entry_type === 'delegation' && entry.status === 'pending').length;
    const finalistCount = communityFinalistCount + delegationFinalistCount;
    const margin = (data.standings || []).length > 1
      ? Number(data.standings[0].points || 0) - Number(data.standings[1].points || 0)
      : 0;
    const stage = statusNames[settings.stage] || settings.stage || 'Неизвестный этап';
    $('#ubmAdminStatus').textContent = stage + ' · Приём заявок: ' + (settings.applications_open ? 'открыт' : 'закрыт') +
      ' · Телеголосование: ' + (settings.voting_open ? 'открыто' : 'закрыто') +
      ' · Второй тур: ' + communityFinalistCount + ' / 10 + ' + delegationFinalistCount + ' делегации' +
      ' · Голосование: ' + Number(settings.current_round || 0);
    $('#ubmAdminToggleRegistration').textContent = settings.applications_open ? 'Закрыть приём заявок' : 'Открыть приём заявок';
    $('#ubmAdminToggleRegistration').disabled = settings.voting_open || Number(settings.current_round) > 0 || settings.stage === 'completed';
    $('#ubmAdminOpenVoting').hidden = Boolean(settings.voting_open) || Number(settings.current_round) > 0;
    $('#ubmAdminOpenVoting').textContent = 'Открыть второй тур · ' + finalistCount + ' участников';
    $('#ubmAdminOpenVoting').disabled = settings.applications_open || communityFinalistCount !== 10 || pendingDelegationCount > 0 || settings.stage === 'completed';
    $('#ubmAdminCloseVoting').hidden = !settings.voting_open;
    updateFinalistCount();
    if (settings.voting_open || settings.applications_open || Number(settings.current_round) > 0 || settings.stage === 'completed') $('#ubmAdminSaveFinalists').disabled = true;
    $('#ubmAdminBallots').textContent = Number(data.ballotCount || 0) + ' голосов';
    renderAdminApplications(entries);
    renderFinalistChoices(entries);
    renderResults($('#ubmAdminStandings'), data.standings || []);
    $('#ubmAdminMargin').textContent = settings.current_round > 0 && !settings.voting_open
      ? 'Отрыв лидера: ' + margin + ' баллов. ' + (margin >= 100 ? 'Требование выполнено: можно объявить победителя.' : 'Для победы нужен отрыв не менее 100 баллов. Нужен дополнительный тур.')
      : settings.voting_open ? 'Голосование идёт. Итоги скрыты от зрителей до публикации.'
      : 'Первый тур выбирает десять пользовательских финалистов. Одобренные заявки делегации автоматически включаются во второй тур.';
    const resultsReady = !settings.voting_open && Number(settings.current_round) > 0 && Array.isArray(data.standings) && data.standings.length > 0;
    $('#ubmAdminPublishResults').hidden = !resultsReady || Boolean(settings.results_published) || margin >= 100;
    $('#ubmAdminExtraRound').hidden = !resultsReady || !settings.results_published || margin >= 100 || settings.stage === 'completed';
    $('#ubmAdminFinish').hidden = !resultsReady || margin < 100 || settings.stage === 'completed';
    if (settings.stage === 'completed') {
      $('#ubmAdminMargin').textContent = 'Отбор завершён. Победитель опубликован.';
    }
  };

  const loadAdminDelegation = async () => {
    const root = $('#ubmAdminDelegationSlots');
    if (!root) return;
    root.replaceChildren(emptyState('Загружаем пять слотов делегации…'));
    try {
      const result = await api('admin_list_ubm_entries');
      const bySlot = new Map((result.entries || []).map(entry => [Number(entry.slot), entry]));
      root.replaceChildren();
      for (let slot = 1; slot <= 5; slot++) {
        const entry = bySlot.get(slot) || {};
        const card = document.createElement('div');
        card.className = 'ubm-delegation-slot';
        const title = document.createElement('strong');
        title.textContent = 'Заявка ' + String(slot).padStart(2, '0');
        const statusTag = entry.id ? makeTag(entry.status) : null;
        const makeField = (caption, type, value, placeholder, maxLength) => {
          const label = document.createElement('label');
          label.textContent = caption;
          const input = document.createElement('input');
          input.type = type;
          if (type !== 'file') input.value = value || '';
          input.placeholder = placeholder;
          if (maxLength) input.maxLength = maxLength;
          label.append(input);
          return input;
        };
        const makeUploadField = (caption, accept, currentUrl, currentText, missingText) => {
          const label = document.createElement('label');
          label.className = 'ubm-delegation-upload';
          label.append(document.createTextNode(caption));
          const input = document.createElement('input');
          input.type = 'file';
          input.accept = accept;
          const note = document.createElement('small');
          note.textContent = missingText;
          if (currentUrl) {
            note.replaceChildren(document.createTextNode('Текущий файл: '));
            const link = document.createElement('a');
            link.href = currentUrl;
            link.target = '_blank';
            link.rel = 'noopener noreferrer';
            link.textContent = currentText;
            note.append(link);
          }
          label.append(input, note);
          return { label, input };
        };
        const artist = makeField('Исполнитель', 'text', entry.artist, 'Имя исполнителя', 120);
        const song = makeField('Песня', 'text', entry.song_title, 'Название композиции', 160);
        const url = makeField('Ссылка', 'url', entry.performance_url, 'https://…', 2048);
        const recapUpload = makeUploadField('Рекап · MP4 / WebM / MOV', 'video/mp4,video/webm,video/quicktime', entry.recap_url, 'Открыть рекап ↗', 'Обязательно · до 50 МБ');
        const photoUpload = makeUploadField('Фото исполнителя · JPG / PNG / WebP', 'image/jpeg,image/png,image/webp', entry.performer_photo_url, 'Открыть фото ↗', 'Обязательно · до 10 МБ');
        const actions = document.createElement('div');
        actions.className = 'ubm-delegation-slot-actions';
        const save = document.createElement('button');
        save.type = 'button';
        save.className = 'button button-small';
        save.textContent = entry.id ? 'Сохранить' : 'Добавить';
        save.addEventListener('click', async () => {
          setBusy(save, true, 'Сохраняем…');
          try {
            const recapFile = recapUpload.input.files[0] || null;
            const photoFile = photoUpload.input.files[0] || null;
            const recapTypes = ['video/mp4', 'video/webm', 'video/quicktime'];
            const photoTypes = ['image/jpeg', 'image/png', 'image/webp'];
            if (recapFile && (!recapTypes.includes(recapFile.type) || recapFile.size > 50 * 1024 * 1024)) {
              throw new Error('Рекап: MP4, WebM или MOV, до 50 МБ.');
            }
            if (photoFile && (!photoTypes.includes(photoFile.type) || photoFile.size > 10 * 1024 * 1024)) {
              throw new Error('Фото: JPG, PNG или WebP, до 10 МБ.');
            }
            if ((!entry.recap_url && !recapFile) || (!entry.performer_photo_url && !photoFile)) {
              throw new Error('Для заявки делегации нужны и рекап, и фото исполнителя.');
            }
            const payload = { slot, artist: artist.value.trim(), songTitle: song.value.trim(), performanceUrl: url.value.trim() };
            const selectedFiles = [
              recapFile ? { name: 'recap', file: recapFile } : null,
              photoFile ? { name: 'performerPhoto', file: photoFile } : null
            ].filter(Boolean);
            if (selectedFiles.length) {
              await window.SpringVisionAPI.requestForm('admin_save_ubm_entry', payload, selectedFiles);
            } else {
              await api('admin_save_ubm_entry', payload);
            }
            setFeedback('ubmAdminMargin', 'Заявка делегации ' + slot + ' отправлена на одобрение с вложениями.', 'success');
            await loadPublic();
            await loadDelegationPublic();
            await loadAdmin();
          } catch (error) {
            setFeedback('ubmAdminMargin', error.message || 'Не удалось сохранить заявку.', 'error');
          } finally { setBusy(save, false); }
        });
        actions.append(save);
        if (entry.id) {
          const remove = document.createElement('button');
          remove.type = 'button';
          remove.className = 'button button-small button-ghost';
          remove.textContent = 'Удалить';
          remove.addEventListener('click', async () => {
            if (!window.confirm('Удалить заявку делегации из слота ' + slot + '?')) return;
            setBusy(remove, true, 'Удаляем…');
            try {
              await api('admin_delete_ubm_entry', { slot });
              setFeedback('ubmAdminMargin', 'Заявка из слота ' + slot + ' удалена.', 'success');
              await loadPublic();
              await loadDelegationPublic();
              await loadAdmin();
            } catch (error) {
              setFeedback('ubmAdminMargin', error.message || 'Не удалось удалить заявку.', 'error');
            } finally { setBusy(remove, false); }
          });
          actions.append(remove);
        }
        if (statusTag) card.append(title, statusTag, artist.parentElement, song.parentElement, url.parentElement, recapUpload.label, photoUpload.label, actions);
        else card.append(title, artist.parentElement, song.parentElement, url.parentElement, recapUpload.label, photoUpload.label, actions);
        root.append(card);
      }
    } catch (error) {
      root.replaceChildren(emptyState(error.message || 'Не удалось загрузить слоты делегации.'));
    }
  };

  const loadAdmin = async () => {
    if (!state.public?.isAdmin || state.adminLoading) return;
    state.adminLoading = true;
    try {
      const data = await api('admin_ubm_list_applications');
      state.admin = data;
      renderAdminControls(data);
      await loadAdminDelegation();
    } finally {
      state.adminLoading = false;
    }
  };

  const reviewEntry = async (entryId, decision, comment, button) => {
    setBusy(button, true, 'Сохраняем…');
    try {
      await api('admin_ubm_review_application', { entryId, decision, comment: String(comment || '').trim() });
      setFeedback('ubmAdminMargin', decision === 'approved' ? 'Заявка одобрена.' : 'Заявка отклонена.', 'success');
      await loadPublic();
      await loadDelegationPublic();
    } catch (error) {
      setFeedback('ubmAdminMargin', error.message || 'Не удалось обработать заявку.', 'error');
    } finally { setBusy(button, false); }
  };

  $('#ubmApplicationForm')?.addEventListener('submit', async (event) => {
    event.preventDefault();
    const button = $('#ubmApplicationSubmit');
    setBusy(button, true, 'Отправляем…');
    setFeedback('ubmApplicationFeedback', '', '');
    try {
      const recap = $('#ubmRecap')?.files?.[0];
      const performerPhoto = $('#ubmPerformerPhoto')?.files?.[0];
      const recapTypes = ['video/mp4', 'video/webm', 'video/quicktime'];
      const photoTypes = ['image/jpeg', 'image/png', 'image/webp'];
      if (!recap || !recap.size || !recapTypes.includes(recap.type)) {
        throw new Error('Прикрепи рекап в формате MP4, WebM или MOV.');
      }
      if (recap.size > 50 * 1024 * 1024) throw new Error('Рекап не должен превышать 50 МБ.');
      if (!performerPhoto || !performerPhoto.size || !photoTypes.includes(performerPhoto.type)) {
        throw new Error('Прикрепи фото исполнителя в формате JPG, PNG или WebP.');
      }
      if (performerPhoto.size > 10 * 1024 * 1024) throw new Error('Фото исполнителя не должно превышать 10 МБ.');
      if (!window.SpringVisionAPI?.configured()) throw new Error('Сервис UBM не настроен.');
      await window.SpringVisionAPI.requestForm('ubm_submit_application', {
        artist: $('#ubmArtist').value.trim(),
        songTitle: $('#ubmSong').value.trim(),
        performanceUrl: $('#ubmPerformanceUrl').value.trim()
      }, [
        { name: 'recap', file: recap },
        { name: 'performerPhoto', file: performerPhoto }
      ]);
      $('#ubmApplicationForm').reset();
      setFeedback('ubmApplicationFeedback', 'Заявка отправлена с рекапом и фото исполнителя. Она ожидает проверки организаторов.', 'success');
      await loadPublic();
    } catch (error) {
      setFeedback('ubmApplicationFeedback', error.message || 'Не удалось отправить заявку.', 'error');
    } finally { setBusy(button, false); }
  });

  $('#ubmVoteSubmit')?.addEventListener('click', async () => {
    const inputs = [...document.querySelectorAll('#ubmVoteCandidates .ubm-vote-input')];
    const allocations = inputs.map(input => ({
      entryId: input.dataset.entryId,
      points: Number(input.value || 0)
    })).filter(item => item.points > 0);
    const button = $('#ubmVoteSubmit');
    setBusy(button, true, 'Сохраняем голос…');
    setFeedback('ubmVoteFeedback', '', '');
    try {
      await api('ubm_televote_submit', { allocations });
      setFeedback('ubmVoteFeedback', 'Голос принят. Спасибо за участие!', 'success');
      await loadPublic();
    } catch (error) {
      setFeedback('ubmVoteFeedback', error.message || 'Не удалось принять голос.', 'error');
    } finally { setBusy(button, false); updateVoteMeter(); }
  });

  $('#ubmAdminRefresh')?.addEventListener('click', async () => {
    try { await loadPublic(); setFeedback('ubmAdminMargin', 'Данные обновлены.', 'success'); }
    catch (error) { setFeedback('ubmAdminMargin', error.message, 'error'); }
  });

  $('#ubmAdminToggleRegistration')?.addEventListener('click', async () => {
    const button = $('#ubmAdminToggleRegistration');
    const open = !Boolean(state.admin?.settings?.applications_open);
    setBusy(button, true, 'Обновляем…');
    try {
      await api('admin_ubm_set_registration', { open });
      await loadPublic();
      setFeedback('ubmAdminMargin', open ? 'Приём заявок открыт.' : 'Приём заявок закрыт.', 'success');
    } catch (error) { setFeedback('ubmAdminMargin', error.message, 'error'); }
    finally { setBusy(button, false); }
  });

  $('#ubmAdminSaveFinalists')?.addEventListener('click', async () => {
    const entryIds = [...document.querySelectorAll('#ubmAdminFinalistChoices input:checked')].map(input => input.value);
    const button = $('#ubmAdminSaveFinalists');
    if (entryIds.length !== 10) return;
    setBusy(button, true, 'Фиксируем…');
    try {
      await api('admin_ubm_set_finalists', { entryIds });
      await loadPublic();
      setFeedback('ubmAdminMargin', 'Десять пользовательских финалистов выбраны. Делегация проходит во второй тур автоматически.', 'success');
    } catch (error) { setFeedback('ubmAdminMargin', error.message, 'error'); }
    finally { setBusy(button, false); updateFinalistCount(); }
  });

  $('#ubmAdminOpenVoting')?.addEventListener('click', async () => {
    const button = $('#ubmAdminOpenVoting');
    setBusy(button, true, 'Открываем…');
    try {
      const result = await api('admin_ubm_open_voting');
      await loadPublic();
      setFeedback('ubmAdminMargin', 'Телеголосование тура ' + result.settings.current_round + ' открыто.', 'success');
    } catch (error) { setFeedback('ubmAdminMargin', error.message, 'error'); }
    finally { setBusy(button, false); }
  });

  $('#ubmAdminCloseVoting')?.addEventListener('click', async () => {
    const button = $('#ubmAdminCloseVoting');
    setBusy(button, true, 'Закрываем…');
    try {
      const result = await api('admin_ubm_close_voting');
      await loadPublic();
      setFeedback('ubmAdminMargin', 'Голосование закрыто. Отрыв лидера: ' + result.margin + ' баллов.', 'success');
    } catch (error) { setFeedback('ubmAdminMargin', error.message, 'error'); }
    finally { setBusy(button, false); }
  });

  $('#ubmAdminPublishResults')?.addEventListener('click', async () => {
    const button = $('#ubmAdminPublishResults');
    setBusy(button, true, 'Публикуем…');
    try {
      await api('admin_ubm_publish_results', { finish: false });
      await loadPublic();
      setFeedback('ubmAdminMargin', 'Результаты тура опубликованы.', 'success');
    } catch (error) { setFeedback('ubmAdminMargin', error.message, 'error'); }
    finally { setBusy(button, false); }
  });

  $('#ubmAdminExtraRound')?.addEventListener('click', async () => {
    const button = $('#ubmAdminExtraRound');
    if (!window.confirm('Открыть дополнительный тур UBM?')) return;
    setBusy(button, true, 'Открываем…');
    try {
      const result = await api('admin_ubm_open_voting');
      await loadPublic();
      setFeedback('ubmAdminMargin', 'Дополнительный тур ' + result.settings.current_round + ' открыт.', 'success');
    } catch (error) { setFeedback('ubmAdminMargin', error.message, 'error'); }
    finally { setBusy(button, false); }
  });

  $('#ubmAdminFinish')?.addEventListener('click', async () => {
    const button = $('#ubmAdminFinish');
    if (!window.confirm('Опубликовать победителя и завершить отбор UBM?')) return;
    setBusy(button, true, 'Публикуем…');
    try {
      await api('admin_ubm_publish_results', { finish: true });
      await loadPublic();
      setFeedback('ubmAdminMargin', 'Победитель опубликован. Отбор завершён.', 'success');
    } catch (error) { setFeedback('ubmAdminMargin', error.message, 'error'); }
    finally { setBusy(button, false); }
  });

  const loadDelegationPublic = async () => {
    const root = $('#ubmEntries');
    const count = $('#ubmEntriesCount');
    const progress = $('#ubmEntriesProgress');
    try {
      const result = await api('public_ubm_entries');
      const bySlot = new Map((result.entries || []).map(entry => [Number(entry.slot), entry]));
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
          artist.className = 'ubm-entry-artist';
          artist.textContent = entry.artist || 'Исполнитель';
          const song = document.createElement('span');
          song.className = 'ubm-entry-song';
          song.textContent = entry.song_title || 'Название песни';
          const media = makeEntryMedia(entry);
          if (media) card.append(media);
          card.append(artist, song, makeTag(entry.status));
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
    } catch (error) {
      if (count) count.textContent = 'Не удалось загрузить список';
      console.warn('Could not load UBM delegation entries:', error);
    }
  };

  const start = async () => {
    try { await loadPublic(); }
    catch (error) { console.warn('Could not load UBM state:', error); }
    await loadDelegationPublic();
  };

  start();

  // Keep the public UBM page fresh while it is open, without polling background tabs.
  window.setInterval(async () => {
    if (document.visibilityState !== 'visible' || state.refreshing) return;
    state.refreshing = true;
    try {
      await loadPublic();
      await loadDelegationPublic();
    } catch (_) {
      // Preserve the last successfully rendered public state on transient network failures.
    } finally {
      state.refreshing = false;
    }
  }, 20000);
})();