(() => {
  'use strict';

  const $ = (selector, root = document) => root.querySelector(selector);
  const themeToggle = $('#themeToggle');
  const themeColorMeta = $('meta[name="theme-color"]');
  const state = {
    data: null,
    busy: false,
    refreshing: false,
    selectedSongId: '',
    openRecaps: new Set(),
    adminFieldsLoaded: false,
    adminScrolled: false
  };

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

  const api = async (action, payload = {}) => {
    if (!window.SpringVisionAPI?.configured()) throw new Error('Сервис голосования не настроен.');
    return window.SpringVisionAPI.request(action, payload);
  };

  const setFeedback = (id, message, type = '') => {
    const node = document.getElementById(id);
    if (!node) return;
    node.textContent = message || '';
    node.classList.toggle('is-error', type === 'error');
    node.classList.toggle('is-success', type === 'success');
  };

  const setBusy = (button, busy, busyText = '') => {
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
    }
  };

  const emptyState = (message) => {
    const node = document.createElement('div');
    node.className = 'ubm-info-card ubm-poll-empty';
    node.textContent = message;
    return node;
  };

  const safeSongUrl = (value) => {
    try {
      const url = new URL(value);
      return url.protocol === 'https:' ? url.href : '';
    } catch (_) {
      return '';
    }
  };

  const renderTracks = (songs) => {
    const root = $('#ubmTrackList');
    root.replaceChildren();
    $('#ubmTrackCount').textContent = songs.length + ' / 3 песни';
    if (songs.length !== 3) {
      root.append(emptyState('Организатор ещё не добавил все три песни. Список появится здесь после заполнения.'));
      return;
    }
    songs.forEach((song, index) => {
      const card = document.createElement('article');
      card.className = 'ubm-poll-track-card';
      const number = document.createElement('span');
      number.className = 'ubm-poll-track-number';
      number.textContent = String(index + 1).padStart(2, '0');
      const artist = document.createElement('strong');
      artist.className = 'ubm-poll-track-artist';
      artist.textContent = song.artist || 'Исполнитель';
      const title = document.createElement('span');
      title.className = 'ubm-poll-track-title';
      title.textContent = song.song_title || 'Название песни';
      card.append(number, artist, title);
      if (song.performer_photo_url) {
        const photo = document.createElement('img');
        photo.className = 'ubm-poll-track-photo';
        photo.src = song.performer_photo_url;
        photo.alt = 'Фото исполнителя ' + (song.artist || '');
        card.append(photo);
      }
      if (song.recap_player_url || song.recap_url) {
        const recapButton = document.createElement('button');
        recapButton.type = 'button';
        recapButton.className = 'ubm-recap-toggle';
        const recapContainer = document.createElement('div');
        recapContainer.className = 'ubm-recap-container';

        const renderRecap = () => {
          const isOpen = state.openRecaps.has(String(song.id));
          recapButton.textContent = isOpen ? 'Скрыть рекап' : '▶ Посмотреть рекап';
          recapButton.setAttribute('aria-expanded', String(isOpen));
          recapContainer.replaceChildren();
          if (!isOpen) return;

          if (song.recap_player_url) {
            const player = document.createElement('iframe');
            player.className = 'ubm-poll-track-recap-player';
            player.src = song.recap_player_url;
            player.title = 'Видео-рекап: ' + (song.song_title || 'песня');
            player.allow = 'accelerometer; gyroscope; autoplay; encrypted-media; picture-in-picture;';
            player.allowFullscreen = true;
            player.loading = 'lazy';
            player.referrerPolicy = 'strict-origin-when-cross-origin';
            recapContainer.append(player);
          } else {
            const video = document.createElement('video');
            video.className = 'ubm-poll-track-recap';
            video.src = song.recap_url;
            video.controls = true;
            video.preload = 'metadata';
            video.playsInline = true;
            video.setAttribute('aria-label', 'Видео-рекап: ' + (song.song_title || 'песня'));
            recapContainer.append(video);
          }
        };

        recapButton.addEventListener('click', () => {
          const key = String(song.id);
          if (state.openRecaps.has(key)) state.openRecaps.delete(key);
          else state.openRecaps.add(key);
          renderRecap();
        });
        renderRecap();
        card.append(recapButton, recapContainer);
      }
      const linkUrl = safeSongUrl(song.performance_url);
      if (linkUrl) {
        const link = document.createElement('a');
        link.className = 'ubm-entry-link';
        link.href = linkUrl;
        link.target = '_blank';
        link.rel = 'noopener noreferrer';
        link.textContent = 'Слушать песню ↗';
        card.append(link);
      }
      root.append(card);
    });
  };

  const renderVote = (data) => {
    const section = $('#ubmVoteSection');
    const root = $('#ubmVoteOptions');
    const songs = data.songs || [];
    const settings = data.settings || {};
    const opened = Boolean(settings.has_opened);
    section.hidden = !opened || songs.length !== 3;
    root.replaceChildren();
    if (section.hidden) return;

    const alreadyVoted = Boolean(data.already_voted);
    const votingOpen = Boolean(settings.voting_open);
    if (alreadyVoted && data.my_vote_song_id) state.selectedSongId = String(data.my_vote_song_id);

    songs.forEach((song, index) => {
      const label = document.createElement('label');
      label.className = 'ubm-poll-vote-option';
      const input = document.createElement('input');
      input.type = 'radio';
      input.name = 'ubm-song-vote';
      input.value = song.id;
      input.checked = state.selectedSongId === String(song.id);
      input.disabled = !votingOpen || alreadyVoted;
      input.addEventListener('change', () => {
        state.selectedSongId = String(song.id);
        updateVoteButton(data);
      });
      const copy = document.createElement('span');
      copy.className = 'ubm-poll-vote-copy';
      const name = document.createElement('strong');
      name.textContent = song.artist;
      const title = document.createElement('small');
      title.textContent = song.song_title;
      copy.append(name, title);
      const number = document.createElement('span');
      number.className = 'ubm-poll-vote-number';
      number.textContent = String(index + 1).padStart(2, '0');
      label.append(input, number, copy);
      root.append(label);
    });

    const submit = $('#ubmVoteSubmit');
    const hint = $('#ubmVoteHint');
    if (alreadyVoted) {
      submit.hidden = true;
      hint.textContent = 'Твой голос уже принят. Повторно проголосовать нельзя.';
      const selected = songs.find(song => String(song.id) === String(data.my_vote_song_id));
      setFeedback('ubmVoteFeedback', selected
        ? 'Твой выбор: «' + selected.song_title + '» · ' + selected.artist + '.'
        : 'Голос учтён. Спасибо за участие!', 'success');
    } else if (!votingOpen) {
      submit.hidden = true;
      hint.textContent = 'Голосование закрыто. Новые голоса больше не принимаются.';
      setFeedback('ubmVoteFeedback', '', '');
    } else {
      submit.hidden = false;
      hint.textContent = state.selectedSongId ? 'Выбор отмечен. Подтверди голос кнопкой.' : 'Можно выбрать только одну песню.';
      setFeedback('ubmVoteFeedback', '', '');
      updateVoteButton(data);
    }
  };

  const updateVoteButton = (data = state.data) => {
    const button = $('#ubmVoteSubmit');
    if (!button || !data) return;
    button.disabled = state.busy ||
      !Boolean(data.settings?.voting_open) ||
      Boolean(data.already_voted) ||
      !state.selectedSongId;
  };

  const renderResults = (data) => {
    const section = $('#ubmResultsSection');
    const songs = data.songs || [];
    const settings = data.settings || {};
    const hasResults = Boolean(settings.has_opened) && songs.length === 3;
    section.hidden = !data.can_view_results || !hasResults;
    if (section.hidden) return;

    const total = Number(data.total_votes || 0);
    $('#ubmResultsEyebrow').textContent = settings.voting_open ? 'ПРОМЕЖУТОЧНЫЕ РЕЗУЛЬТАТЫ' : 'ИТОГОВЫЕ РЕЗУЛЬТАТЫ';
    $('#ubmResultsCaption').textContent = settings.voting_open
      ? 'Результаты обновляются автоматически во время голосования.'
      : 'Голосование закрыто. Показаны все принятые голоса.';
    $('#ubmResultsCount').textContent = total + (total === 1 ? ' голос' : (total > 1 && total < 5 ? ' голоса' : ' голосов'));
    const root = $('#ubmPollResults');
    root.replaceChildren();

    songs.forEach((song, index) => {
      const count = Number(song.vote_count || 0);
      const percent = total ? (count / total) * 100 : 0;
      const row = document.createElement('article');
      row.className = 'ubm-poll-result-row';

      const top = document.createElement('div');
      top.className = 'ubm-poll-result-top';
      const copy = document.createElement('div');
      copy.className = 'ubm-poll-result-copy';
      const number = document.createElement('span');
      number.className = 'ubm-poll-result-number';
      number.textContent = String(index + 1).padStart(2, '0');
      const title = document.createElement('strong');
      title.textContent = song.artist;
      const subtitle = document.createElement('small');
      subtitle.textContent = song.song_title;
      copy.append(number, title, subtitle);
      const value = document.createElement('strong');
      value.className = 'ubm-poll-result-value';
      value.textContent = count + ' · ' + Math.round(percent) + '%';
      top.append(copy, value);

      const track = document.createElement('div');
      track.className = 'ubm-poll-result-track';
      const fill = document.createElement('span');
      fill.style.width = percent + '%';
      track.append(fill);
      row.append(top, track);
      root.append(row);
    });
  };

  const fillAdminFields = (songs) => {
    const bySlot = new Map((songs || []).map(song => [Number(song.slot), song]));
    for (let slot = 1; slot <= 3; slot++) {
      const song = bySlot.get(slot) || {};
      $('#ubmTrackArtist' + slot).value = song.artist || '';
      $('#ubmTrackTitle' + slot).value = song.song_title || '';
      $('#ubmTrackUrl' + slot).value = song.performance_url || '';
      const photoInput = $('#ubmTrackPhoto' + slot);
      const recapInput = $('#ubmTrackRecap' + slot);
      if (photoInput) photoInput.value = '';
      if (recapInput) recapInput.value = '';
    }
    state.adminFieldsLoaded = true;
  };

  const renderAdmin = (data) => {
    const panel = $('#ubmAdminPanel');
    panel.hidden = !data.isAdmin;
    if (!data.isAdmin) return;

    const settings = data.settings || {};
    const songs = data.songs || [];
    const total = Number(data.total_votes || 0);
    const opened = Boolean(settings.has_opened);
    const votingOpen = Boolean(settings.voting_open);

    if (!state.adminFieldsLoaded) fillAdminFields(songs);

    $('#ubmAdminStatus').textContent =
      (votingOpen ? 'Голосование открыто' : (opened ? 'Голосование закрыто' : 'Голосование ещё не запускалось')) +
      ' · ' + total + (total === 1 ? ' голос' : (total > 1 && total < 5 ? ' голоса' : ' голосов'));

    const saveButton = $('#ubmAdminSaveTracks');
    saveButton.disabled = !Boolean(data.can_edit_tracks) || state.busy;
    $('#ubmTrackEditHelp').textContent = total > 0
      ? 'Список зафиксирован: после первого принятого голоса менять песни нельзя.'
      : (votingOpen
        ? 'Сначала закрой голосование, чтобы изменить список песен.'
        : 'Укажи исполнителя, название песни и ссылку для каждой позиции. Все три позиции обязательны.');

    const toggleButton = $('#ubmAdminToggleVoting');
    toggleButton.textContent = votingOpen ? 'Закрыть голосование' : (opened ? 'Возобновить голосование' : 'Открыть голосование');
    toggleButton.disabled = state.busy || (!votingOpen && songs.length !== 3);
    $('#ubmAdminRefresh').disabled = state.busy;
  };

  const renderState = (data) => {
    state.data = data;
    const songs = data.songs || [];
    const settings = data.settings || {};
    const votingOpen = Boolean(settings.voting_open);
    const opened = Boolean(settings.has_opened);

    const status = !songs.length
      ? 'Подготовка'
      : (votingOpen ? 'Открыто' : (opened ? 'Закрыто' : 'Скоро'));
    $('#ubmPollStatus').textContent = status;
    const totalVotesNode = $('#ubmTotalVotes');
    if (totalVotesNode) {
      const totalVotesStat = totalVotesNode.parentElement;
      if (totalVotesStat) totalVotesStat.style.display = data.can_view_results ? '' : 'none';
      if (data.can_view_results) totalVotesNode.textContent = String(data.total_votes || 0);
    }

    renderTracks(songs);
    renderVote(data);
    renderResults(data);
    renderAdmin(data);
    if (location.hash === '#admin' && data.isAdmin && !state.adminScrolled) {
      state.adminScrolled = true;
      window.setTimeout(() => $('#ubmAdminPanel')?.scrollIntoView({ behavior: 'smooth', block: 'start' }), 100);
    }
  };

  const loadState = async () => {
    const data = await api('ubm_poll_state');
    renderState(data);
    return data;
  };

  $('#ubmVoteSubmit')?.addEventListener('click', async () => {
    if (!state.selectedSongId || state.busy) return;
    const button = $('#ubmVoteSubmit');
    state.busy = true;
    setBusy(button, true, 'Отправляем…');
    setFeedback('ubmVoteFeedback', '', '');
    try {
      await api('ubm_poll_vote', { songId: state.selectedSongId });
      state.selectedSongId = '';
      await loadState();
      setFeedback('ubmVoteFeedback', 'Голос принят. Спасибо за участие!', 'success');
    } catch (error) {
      setFeedback('ubmVoteFeedback', error.message || 'Не удалось принять голос.', 'error');
    } finally {
      state.busy = false;
      if (state.data) {
        renderState(state.data);
        updateVoteButton(state.data);
      }
    }
  });

  const uploadCloudflarePost = (uploadUrl, file, onProgress) => new Promise((resolve, reject) => {
    const form = new FormData();
    form.append('file', file, file.name);
    const xhr = new XMLHttpRequest();
    xhr.open('POST', uploadUrl);
    xhr.upload.addEventListener('progress', event => {
      if (event.lengthComputable) onProgress(Math.round((event.loaded / event.total) * 100));
    });
    xhr.addEventListener('load', () => {
      if (xhr.status >= 200 && xhr.status < 300) resolve();
      else reject(new Error('Cloudflare не принял рекап (HTTP ' + xhr.status + ').'));
    });
    xhr.addEventListener('error', () => reject(new Error('Сеть оборвала загрузку рекапа в Cloudflare.')));
    xhr.addEventListener('abort', () => reject(new Error('Загрузка рекапа была прервана.')));
    xhr.send(form);
  });

  const uploadCloudflareTus = async (uploadUrl, file, onProgress) => {
    const head = await fetch(uploadUrl, {
      method: 'HEAD',
      headers: { 'Tus-Resumable': '1.0.0' }
    });
    if (!head.ok) throw new Error('Cloudflare не подтвердил resumable-загрузку (HTTP ' + head.status + ').');
    let offset = Number(head.headers.get('Upload-Offset') || 0);
    const chunkSize = 50 * 1024 * 1024;
    const minChunkSize = 5 * 1024 * 1024;
    const alignment = 256 * 1024;
    while (offset < file.size) {
      const remaining = file.size - offset;
      let nextSize = Math.min(chunkSize, remaining);
      if (remaining > chunkSize && remaining - nextSize < minChunkSize) {
        nextSize = Math.floor((remaining - minChunkSize) / alignment) * alignment;
      }
      const chunk = file.slice(offset, offset + nextSize);
      const response = await fetch(uploadUrl, {
        method: 'PATCH',
        headers: {
          'Tus-Resumable': '1.0.0',
          'Upload-Offset': String(offset),
          'Content-Type': 'application/offset+octet-stream'
        },
        body: chunk
      });
      if (!response.ok) throw new Error('Cloudflare прервал resumable-загрузку (HTTP ' + response.status + ').');
      const reportedOffset = Number(response.headers.get('Upload-Offset'));
      offset = Number.isFinite(reportedOffset) && reportedOffset > offset ? reportedOffset : offset + chunk.size;
      onProgress(Math.min(100, Math.round((offset / file.size) * 100)));
    }
  };

  const uploadRecapToCloudflare = async (slot, file) => {
    const ticket = await api('admin_ubm_stream_create_upload', {
      fileSize: file.size, fileName: file.name, fileType: file.type
    });
    const onProgress = percent => setFeedback('ubmAdminFeedback',
      'Загрузка рекапа №' + slot + ' в Cloudflare Stream: ' + percent + '%', '');
    if (ticket.method === 'post') await uploadCloudflarePost(ticket.upload_url, file, onProgress);
    else if (ticket.method === 'tus') await uploadCloudflareTus(ticket.upload_url, file, onProgress);
    else throw new Error('Cloudflare вернул неизвестный способ загрузки.');
    return ticket.uid;
  };

  $('#ubmAdminSaveTracks')?.addEventListener('click', async () => {
    if (state.busy) return;
    const songs = [];
    for (let slot = 1; slot <= 3; slot++) {
      songs.push({
        artist: $('#ubmTrackArtist' + slot).value.trim(),
        song_title: $('#ubmTrackTitle' + slot).value.trim(),
        performance_url: $('#ubmTrackUrl' + slot).value.trim()
      });
    }
    const button = $('#ubmAdminSaveTracks');
    state.busy = true;
    setBusy(button, true, 'Сохраняем…');
    setFeedback('ubmAdminFeedback', '', '');
    const uploadedStreamUids = [];
    try {
      const files = [];
      for (let slot = 1; slot <= 3; slot++) {
        const photo = $('#ubmTrackPhoto' + slot).files?.[0];
        const recap = $('#ubmTrackRecap' + slot).files?.[0];
        if (photo) files.push({ name: 'photo' + slot, file: photo });
        if (recap) {
          const uid = await uploadRecapToCloudflare(slot, recap);
          uploadedStreamUids.push(uid);
          songs[slot - 1].recap_stream_uid = uid;
        }
      }
      await window.SpringVisionAPI.requestForm('admin_ubm_poll_save_tracks', { songs: JSON.stringify(songs) }, files);
      uploadedStreamUids.length = 0;
      state.adminFieldsLoaded = false;
      await loadState();
      setFeedback('ubmAdminFeedback', 'Все три песни сохранены. Видео-рекапы размещены в Cloudflare Stream.', 'success');
    } catch (error) {
      for (const uid of uploadedStreamUids) {
        try { await api('admin_ubm_stream_delete', { uid }); } catch (_) {}
      }
      setFeedback('ubmAdminFeedback', error.message || 'Не удалось сохранить песни.', 'error');
    } finally {
      state.busy = false;
      if (state.data) renderState(state.data);
    }
  });

  $('#ubmAdminToggleVoting')?.addEventListener('click', async () => {
    if (state.busy || !state.data) return;
    const open = !Boolean(state.data.settings?.voting_open);
    if (!open && !window.confirm('Закрыть голосование? После закрытия новые голоса приниматься не будут.')) return;
    const button = $('#ubmAdminToggleVoting');
    state.busy = true;
    setBusy(button, true, open ? 'Открываем…' : 'Закрываем…');
    setFeedback('ubmAdminFeedback', '', '');
    try {
      await api('admin_ubm_poll_toggle', { open });
      await loadState();
      setFeedback('ubmAdminFeedback', open ? 'Голосование открыто.' : 'Голосование закрыто.', 'success');
    } catch (error) {
      setFeedback('ubmAdminFeedback', error.message || 'Не удалось изменить статус голосования.', 'error');
    } finally {
      state.busy = false;
      if (state.data) renderState(state.data);
    }
  });

  $('#ubmAdminStreamTest')?.addEventListener('click', async () => {
    if (state.busy) return;
    const button = $('#ubmAdminStreamTest');
    state.busy = true;
    setBusy(button, true, 'Проверяем…');
    setFeedback('ubmAdminFeedback', 'Проверяем доступ к Cloudflare Stream…', '');
    try {
      const result = await api('admin_ubm_stream_test');
      const cleanup = result.temporary_upload_deleted
        ? 'Тестовую запись сразу удалили.'
        : 'Временная ссылка истечёт через несколько минут.';
      setFeedback('ubmAdminFeedback', 'Cloudflare Stream подключён: тестовая ссылка успешно создана. ' + cleanup, 'success');
    } catch (error) {
      setFeedback('ubmAdminFeedback', error.message || 'Не удалось проверить Cloudflare Stream.', 'error');
    } finally {
      state.busy = false;
      setBusy(button, false);
      if (state.data) renderAdmin(state.data);
    }
  });

  $('#ubmAdminRefresh')?.addEventListener('click', async () => {
    const button = $('#ubmAdminRefresh');
    setBusy(button, true, 'Обновляем…');
    try {
      await loadState();
      setFeedback('ubmAdminFeedback', 'Данные обновлены.', 'success');
    } catch (error) {
      setFeedback('ubmAdminFeedback', error.message || 'Не удалось обновить данные.', 'error');
    } finally {
      setBusy(button, false);
      if (state.data) renderAdmin(state.data);
    }
  });

  const start = async () => {
    try {
      await loadState();
    } catch (error) {
      $('#ubmPollStatus').textContent = 'Нет связи';
      $('#ubmTrackList').replaceChildren(emptyState(error.message || 'Не удалось загрузить список песен. Открой мини-приложение через Telegram и обнови страницу.'));
      console.warn('Could not load UBM poll:', error);
    }
  };

  start();

  window.setInterval(async () => {
    if (document.visibilityState !== 'visible' || state.refreshing || state.busy) return;
    state.refreshing = true;
    try {
      await loadState();
    } catch (error) {
      console.warn('Could not refresh UBM poll:', error);
    } finally {
      state.refreshing = false;
    }
  }, 20000);
})();
