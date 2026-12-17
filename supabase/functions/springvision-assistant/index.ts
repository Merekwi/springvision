import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

const BUCKET = "springvision-private";
const POINTS = [12, 10, 8, 7, 6, 5, 4, 3, 2, 1];
const PRIMARY_BOT_USERNAME = "SpringVisionnbot";
const KEYBOARD = {
  keyboard: [
    [{ text: "Продолжить" }, { text: "Регистрация" }],
    [{ text: "Забронировать страну" }, { text: "Отменить бронь" }],
    [{ text: "Жюри" }, { text: "Телеголосование" }],
    [{ text: "Статус" }, { text: "Помощь" }],
    [{ text: "Проверить привязку" }, { text: "Отмена" }],
  ],
  resize_keyboard: true,
  is_persistent: true,
};

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" },
  });

async function sha256Hex(value: string) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function randomLinkToken() {
  const bytes = crypto.getRandomValues(new Uint8Array(27));
  return [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function normalize(value: string) {
  return String(value || "").normalize("NFKC").toLocaleLowerCase("ru")
    .replace(/[ё]/g, "е").replace(/[^\p{L}\p{N}]+/gu, " ").trim();
}

function normalizeSongKey(value: string) {
  return String(value || "").normalize("NFKC").toLocaleLowerCase("en-US")
    .replace(/[^\p{L}\p{N}]+/gu, "");
}

function isOpenWindow(opensAt: string | null, closesAt: string | null) {
  const now = Date.now();
  return Boolean(opensAt && closesAt && now >= Date.parse(opensAt) && now <= Date.parse(closesAt));
}

function parseAiJson(content: unknown): Record<string, any> | null {
  if (typeof content !== "string") return null;
  try {
    const value = JSON.parse(content);
    return value && typeof value === "object" && !Array.isArray(value) ? value : null;
  } catch {
    const match = content.match(/\{[\s\S]*\}/);
    if (!match) return null;
    try {
      const value = JSON.parse(match[0]);
      return value && typeof value === "object" && !Array.isArray(value) ? value : null;
    } catch {
      return null;
    }
  }
}

async function askOpenRouter(apiKey: string, model: string, system: string, user: string) {
  const response = await fetch("https://openrouter.ai/api/v1/chat/completions", {
    method: "POST",
    signal: AbortSignal.timeout(15000),
    headers: {
      "Authorization": "Bearer " + apiKey,
      "Content-Type": "application/json",
      "HTTP-Referer": "https://merekwi.github.io/springvision/",
      "X-OpenRouter-Title": "SpringVision Text Assistant",
    },
    body: JSON.stringify({
      model,
      messages: [
        { role: "system", content: system },
        { role: "user", content: user },
      ],
      response_format: { type: "json_object" },
      provider: { require_parameters: true },
      temperature: 0.1,
      max_tokens: 220,
    }),
  });
  const result = await response.json().catch(() => ({}));
  if (!response.ok) {
    console.error("OpenRouter request failed:", response.status, result?.error?.message || "unknown");
    throw new Error("Нейросеть временно недоступна. Попробуйте ещё раз через минуту.");
  }
  const parsed = parseAiJson(result?.choices?.[0]?.message?.content);
  if (!parsed) throw new Error("Не удалось разобрать ответ нейросети. Повторите сообщение.");
  return parsed;
}

async function classifyIntent(apiKey: string, model: string, text: string) {
  const result = await askOpenRouter(
    apiKey, model,
    "Ты маршрутизатор текстового бота SpringVision. По сообщению выбери ровно один intent из register, reserve, cancel_reservation, jury, televote, help, cancel, unknown. Не выполняй действий, не придумывай факты. Верни JSON: {\"intent\":\"...\"}.",
    JSON.stringify({ message: text }),
  );
  const allowed = ["register", "reserve", "cancel_reservation", "jury", "televote", "help", "cancel", "unknown"];
  return allowed.includes(String(result.intent)) ? String(result.intent) : "unknown";
}

async function getYoutubeMetadata(url: string) {
  try {
    const endpoint = "https://www.youtube.com/oembed?url=" + encodeURIComponent(url) + "&format=json";
    const response = await fetch(endpoint, {
      method: "GET",
      headers: { "Accept": "application/json" },
      signal: AbortSignal.timeout(7000),
    });
    if (!response.ok) return null;
    const data = await response.json().catch(() => null);
    if (!data || typeof data.title !== "string" || typeof data.author_name !== "string") return null;
    return {
      title: data.title.slice(0, 300),
      author: data.author_name.slice(0, 160),
      authorUrl: typeof data.author_url === "string" ? data.author_url.slice(0, 500) : null,
      provider: typeof data.provider_name === "string" ? data.provider_name.slice(0, 80) : "YouTube",
    };
  } catch (error) {
    console.warn("YouTube metadata lookup unavailable:", error);
    return null;
  }
}

async function verifyArtistAndSong(apiKey: string, model: string, artist: string, songTitle: string, video: any) {
  const fallback = {
    verdict: "unverified",
    reason: video
      ? "ИИ не смог надёжно сопоставить данные. Сверьте исполнителя и название с самим видео."
      : "YouTube не предоставил данные ролика, поэтому автоматическая проверка не завершена.",
  };
  try {
    const result = await askOpenRouter(
      apiKey,
      model,
      'Ты проверяешь музыкальную заявку SpringVision. Не редактируй, не исправляй, не переводи, не транслитерируй и не переписывай строки artist и songTitle. Они должны остаться в исходном виде. Сопоставь исполнителя и название песни с метаданными ролика YouTube, а при необходимости используй собственные знания о музыке. Верни только JSON: {"verdict":"match|possible_mismatch|unverified","reason":"краткое объяснение на русском"}. match ставь только если нет существенного противоречия и соответствие достаточно надёжное. possible_mismatch ставь при конкретном несовпадении исполнителя или песни с роликом. Не считай канал лейбла, конкурса, телеканала или перезаливщика исполнителем автоматически. Если данных мало или не уверен, выбери unverified. Никогда не предлагай исправленный вариант и не меняй исходные значения.',
      JSON.stringify({
        artist,
        songTitle,
        youtubeVideo: video ? { title: video.title, channel: video.author, provider: video.provider } : null,
      }),
    );
    const allowed = ["match", "possible_mismatch", "unverified"];
    const verdict = allowed.includes(String(result.verdict)) ? String(result.verdict) : "unverified";
    const reason = typeof result.reason === "string" ? result.reason.trim().slice(0, 280) : "";
    return { verdict, reason: reason || fallback.reason };
  } catch (error) {
    console.warn("Artist/song verification unavailable:", error);
    return fallback;
  }
}

function verificationLabel(verification: any) {
  if (verification?.verdict === "match") return "совпадение подтверждено";
  if (verification?.verdict === "possible_mismatch") return "возможно, есть расхождение";
  return "не удалось подтвердить автоматически";
}

async function telegramCall(token: string, method: string, body: Record<string, unknown> = {}) {
  const response = await fetch("https://api.telegram.org/bot" + token + "/" + method, {
    method: "POST",
    signal: AbortSignal.timeout(12000),
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok || !data.ok) {
    console.error("Telegram API error:", method, response.status, data.description || "unknown");
    throw new Error(String(data.description || "Telegram API request failed"));
  }
  return data.result || {};
}

async function sendText(token: string, chatId: number, text: string, replyMarkup: unknown = KEYBOARD) {
  await telegramCall(token, "sendMessage", {
    chat_id: chatId, text, disable_web_page_preview: true, reply_markup: replyMarkup,
  });
}

async function loadProfile(db: any, telegramId: number) {
  const result = await db.from("profiles").select("id,telegram_id,telegram_username,display_name,role")
    .eq("telegram_id", telegramId).maybeSingle();
  if (result.error) throw new Error("Не удалось загрузить профиль SpringVision.");
  if (!result.data) return null;
  return result.data;
}

async function findLink(db: any, telegramId: number) {
  const result = await db.from("springvision_assistant_link_challenges")
    .select("token_hash,linked_at,created_at")
    .eq("assistant_telegram_id", telegramId)
    .eq("linked_telegram_id", telegramId)
    .not("linked_at", "is", null)
    .order("created_at", { ascending: false }).limit(1).maybeSingle();
  if (result.error) throw new Error("Не удалось проверить привязку аккаунта.");
  return result.data || null;
}

async function startLink(db: any, token: string, chatId: number) {
  const oldChallenges = await db.from("springvision_assistant_link_challenges")
    .delete().eq("assistant_telegram_id", chatId).is("linked_at", null);
  if (oldChallenges.error) throw new Error("Не удалось обновить код привязки.");
  const rawToken = randomLinkToken();
  const tokenHash = await sha256Hex(rawToken);
  const saved = await db.from("springvision_assistant_link_challenges").insert({
    token_hash: tokenHash,
    assistant_telegram_id: chatId,
    expires_at: new Date(Date.now() + 10 * 60 * 1000).toISOString(),
  });
  if (saved.error) throw new Error("Не удалось создать код привязки. Попробуйте ещё раз.");
  const url = "https://t.me/" + PRIMARY_BOT_USERNAME + "?start=svassist_" + rawToken;
  await sendText(token, chatId,
    "Чтобы помощник мог принимать заявки и голоса от вашего имени, сначала подтвердите аккаунт через основной бот SpringVision.\n\n1. Нажмите «Открыть основной бот».\n2. Нажмите START.\n3. Вернитесь сюда и нажмите «Проверить привязку».\n\nСсылка одноразовая и действует 10 минут.",
    { inline_keyboard: [[{ text: "Открыть основной бот", url }], [{ text: "Проверить привязку", callback_data: "check_link" }]] });
}

async function saveSession(db: any, telegramId: number, profileId: string, state: Record<string, any>) {
  const result = await db.from("springvision_assistant_sessions").upsert({
    telegram_id: telegramId, profile_id: profileId, state,
    updated_at: new Date().toISOString(),
    expires_at: new Date(Date.now() + 14 * 24 * 60 * 60 * 1000).toISOString(),
  }, { onConflict: "telegram_id" });
  if (result.error) throw new Error("Не удалось сохранить состояние диалога.");
}

async function getSession(db: any, telegramId: number, profileId: string) {
  const result = await db.from("springvision_assistant_sessions")
    .select("state,expires_at,profile_id").eq("telegram_id", telegramId).maybeSingle();
  if (result.error) throw new Error("Не удалось загрузить диалог.");
  if (!result.data || String(result.data.profile_id) !== String(profileId) || Date.parse(result.data.expires_at) <= Date.now()) {
    await saveSession(db, telegramId, profileId, {});
    return {} as Record<string, any>;
  }
  return (result.data.state && typeof result.data.state === "object" ? result.data.state : {}) as Record<string, any>;
}

async function resumeConversation(db: any, profile: any, telegramId: number, token: string, chatId: number) {
  const state = await getSession(db, telegramId, profile.id);
  if (!state.flow) {
    await sendText(token, chatId, "У вас нет незавершённого сценария. Выберите действие:", KEYBOARD);
    return;
  }
  if (state.flow === "country_reservation") {
    await sendText(token, chatId, "Вы выбираете страну для временной брони. После выбора она будет закреплена за вами на 3 часа. Зарегистрироваться можно здесь или в Mini App.");
    await sendNumberedList(token, chatId, "Свободные страны для брони", state.countryOptions || [],
      (country: any, index: number) => (index + 1) + ". " + country.name + " (" + country.code + ")", 3200);
    return;
  }
  if (state.flow === "registration") {
    const data = state.data || {};
    const prompts: Record<string, string> = {
      country: "Продолжим регистрацию. Выберите страну по номеру или названию из списка ниже.",
      artist: "Продолжим регистрацию. Как называется исполнитель?",
      song: "Продолжим регистрацию. Как называется песня?",
      performanceUrl: "Продолжим регистрацию. Пришлите ссылку на выступление или клип.",
      recap: "Продолжим регистрацию. Отправьте рекап как видео MP4, WebM или MOV (до 20 МБ в текстовом боте; до 50 МБ в Mini App).",
      photo: "Продолжим регистрацию. Отправьте фотографию исполнителя (JPG, PNG или WebP, до 10 МБ).",
      verify: "Проверка исполнителя и песни завершена или требует ручной проверки. Вы можете подтвердить исходные данные или вернуться к редактированию.",
      confirm: "Вы остановились на подтверждении заявки. Проверьте данные ниже и подтвердите отправку или отмените её.",
    };
    let message = prompts[String(state.step || "")] || "Регистрация сохранена. Продолжим с последнего шага.";
    if (state.step === "verify") {
      const verification = state.data?.identityVerification;
      const video = state.data?.youtubeMetadata;
      message += "\n\nИсполнитель: " + String(state.data?.artist || "") +
        "\nПесня: " + String(state.data?.songTitle || "") +
        "\nПроверка ИИ: " + verificationLabel(verification) +
        (verification?.reason ? "\nКомментарий: " + verification.reason : "") +
        (video ? "\nВидео YouTube: " + video.title + " · канал: " + video.author : "\nМетаданные YouTube недоступны") +
        "\n\nОтветьте «Подтвердить» или выберите «Изменить исполнителя», «Изменить песню», «Изменить ссылку».";
    }
    if (state.step === "confirm") {
      const country = (state.countryOptions || []).find((c: any) => c.code === data.countryCode);
      message += "\n\nСезон: " + data.seasonTitle + "\nСтрана: " + (country?.name || data.countryCode) +
        "\nИсполнитель: " + data.artist + "\nПесня: " + data.songTitle + "\nВидео: " + data.performanceUrl +
        "\nРекап: " + (data.recap ? "прикреплён" : "не прикреплён") +
        "\nФото: " + (data.performerPhoto ? "прикреплено" : "не прикреплено") +
        "\n\nОтветьте «Подтвердить» или «Отмена».";
    }
    await sendText(token, chatId, message);
    if (state.step === "country") {
      await sendNumberedList(token, chatId, "Свободные страны", state.countryOptions || [],
        (country: any, index: number) => (index + 1) + ". " + country.name + " (" + country.code + ")", 3200);
    }
    return;
  }
  if (state.flow === "jury" || state.flow === "televote") {
    const votes = Array.isArray(state.data?.votes) ? state.data.votes : [];
    const kind = state.flow === "jury" ? "жюри" : "телеголосование";
    if (state.step === "confirm") {
      const summary = votes.map((vote: any) => {
        const row = (state.targets || []).find((item: any) => String(item.id) === String(vote.submissionId));
        return vote.points + " — " + (row ? submissionCountry(row) : "Страна");
      }).join("\n");
      await sendText(token, chatId, "Вы остановились на подтверждении бюллетеня " + kind + ".\n\n" + summary +
        "\n\nОтветьте «Подтвердить» или «Отмена».");
      return;
    }
    if (state.step === "target_confirm" && state.data?.pendingSelection) {
      const pending = state.data.pendingSelection;
      const selected = (state.targets || []).find((row: any) => String(row.id) === String(pending.submissionId));
      if (selected) {
        await sendText(token, chatId,
          "Вы остановились на подтверждении выбора.\n\n" +
          submissionCountry(selected) + " — " + selected.artist + " / " + selected.song_title +
          "\n\nПоставить этому участнику " + pending.points + " баллов?",
          { inline_keyboard: [[
            { text: "Верно", callback_data: "vote_pick_yes" },
            { text: "Не верно", callback_data: "vote_pick_no" },
          ]] });
        return;
      }
    }
    const point = POINTS[votes.length];
    await sendText(token, chatId, "Продолжим голосование " + kind + " в сезоне «" + state.data.seasonTitle + "». Следующая оценка: " + point + " баллов.");
    await sendVotingCountryChooser(token, chatId, state, Number(state.data?.votingPage || 0));
    return;
  }
  await saveSession(db, telegramId, profile.id, {});
  await sendText(token, chatId, "Старый сценарий не удалось восстановить. Выберите действие:", KEYBOARD);
}

async function latestSeason(db: any) {
  const result = await db.from("seasons").select("id,season_number,title,status,registration_opens_at,registration_closes_at,jury_voting_open,jury_deadline,televote_open,televote_deadline")
    .not("status", "eq", "archived").order("season_number", { ascending: false }).limit(1).maybeSingle();
  if (result.error) throw new Error("Не удалось загрузить текущий сезон.");
  return result.data || null;
}

async function listAvailableCountries(db: any, seasonId: string, profileId: string) {
  const nowIso = new Date().toISOString();
  const [expired, temporaryExpired] = await Promise.all([
    db.from("season_country_reservations").update({ status: "expired", updated_at: nowIso })
      .eq("status", "reserved").not("expires_at", "is", null).lte("expires_at", nowIso),
    db.from("season_country_temporary_reservations").update({ status: "expired", updated_at: nowIso })
      .eq("status", "reserved").lte("expires_at", nowIso),
  ]);
  if (expired.error || temporaryExpired.error) throw new Error("Не удалось обновить срок резервации страны.");
  const [countriesResult, submissionsResult, reservationsResult, ownReservationResult, temporaryReservationsResult] = await Promise.all([
    db.from("countries").select("code,name").eq("enabled", true).order("name", { ascending: true }),
    db.from("submissions").select("country_code").eq("season_id", seasonId).in("status", ["pending", "approved"]),
    db.from("season_country_reservations").select("country_code,user_id,target_season_id,expires_at").eq("status", "reserved"),
    db.from("season_country_reservations").select("country_code,target_season_id,expires_at").eq("user_id", profileId).eq("status", "reserved").maybeSingle(),
    db.from("season_country_temporary_reservations").select("country_code,user_id,expires_at")
      .eq("season_id", seasonId).eq("status", "reserved").gt("expires_at", nowIso),
  ]);
  if (countriesResult.error || submissionsResult.error || reservationsResult.error ||
      ownReservationResult.error || temporaryReservationsResult.error) {
    throw new Error("Не удалось получить список свободных стран.");
  }
  const occupied = new Set((submissionsResult.data || []).map((r: any) => String(r.country_code)));
  const now = Date.now();
  const reservations = (reservationsResult.data || []).filter((r: any) => !r.expires_at || Date.parse(r.expires_at) > now);
  const ownReservation = ownReservationResult.data || null;
  if (ownReservation && ownReservation.expires_at && Date.parse(ownReservation.expires_at) <= now) {
    throw new Error("Срок вашей резервации страны истёк. Свяжитесь с организатором.");
  }
  if (ownReservation && ownReservation.target_season_id === seasonId) {
    return {
      countries: (countriesResult.data || []).filter((c: any) => c.code === ownReservation.country_code),
      ownReservation, ownTemporaryReservation: null
    };
  }
  if (ownReservation) throw new Error("У вас есть действующая резервация страны для другого сезона. Сначала используйте её или дождитесь освобождения.");

  const temporaryReservations = temporaryReservationsResult.data || [];
  const ownTemporaryReservation = temporaryReservations.find((r: any) => String(r.user_id) === String(profileId)) || null;
  if (ownTemporaryReservation) {
    return {
      countries: (countriesResult.data || []).filter((c: any) => c.code === ownTemporaryReservation.country_code),
      ownReservation: null, ownTemporaryReservation
    };
  }

  const heldByOthers = new Set([
    ...reservations.filter((r: any) => String(r.user_id) !== String(profileId)).map((r: any) => String(r.country_code)),
    ...temporaryReservations.filter((r: any) => String(r.user_id) !== String(profileId)).map((r: any) => String(r.country_code)),
  ]);
  const available = (countriesResult.data || []).filter((c: any) =>
    !occupied.has(String(c.code)) && !heldByOthers.has(String(c.code))
  );
  return { countries: available, ownReservation: null, ownTemporaryReservation: null };
}
function resolveCountry(raw: string, options: any[]) {
  const key = normalize(raw);
  if (!key) return null;
  const numeric = Number(key);
  if (Number.isInteger(numeric) && numeric >= 1 && numeric <= options.length) return options[numeric - 1];
  const exact = options.filter((c: any) => normalize(c.code) === key || normalize(c.name) === key);
  if (exact.length === 1) return exact[0];
  if (exact.length > 1) return null;
  const prefix = options.filter((c: any) => normalize(c.name).startsWith(key) || key.startsWith(normalize(c.name)));
  return prefix.length === 1 ? prefix[0] : null;
}

async function chooseCountryFromMessage(raw: string, options: any[], apiKey: string, model: string) {
  const exact = resolveCountry(raw, options);
  if (exact || !raw.trim()) return exact;
  try {
    const result = await askOpenRouter(apiKey, model,
      "Выбери страну только из переданного списка. Понимай естественные формулировки и падежи русского языка, но не угадывай. Верни JSON {\"countryCode\":\"ТОЧНЫЙ КОД ИЗ СПИСКА ИЛИ ПУСТАЯ СТРОКА\"}.",
      JSON.stringify({ message: raw.slice(0, 1000), options: options.map((c: any) => ({ code: c.code, name: c.name })) }));
    const selectedCode = String(result.countryCode || "").trim().toLowerCase();
    return options.find((c: any) => String(c.code).toLowerCase() === selectedCode) || null;
  } catch (error) {
    console.warn("Country selection AI fallback:", error);
    return null;
  }
}

function submissionCountry(row: any) {
  const relation = row.countries;
  return (Array.isArray(relation) ? relation[0]?.name : relation?.name) || row.country_code || "Страна не указана";
}

function resolveSubmission(raw: string, options: any[]) {
  const value = normalize(raw);
  const numeric = Number(value);
  if (Number.isInteger(numeric) && numeric >= 1 && numeric <= options.length) return options[numeric - 1];
  const matches = options.filter((row: any) => {
    const country = normalize(submissionCountry(row));
    const artist = normalize(row.artist);
    const song = normalize(row.song_title);
    return country === value || normalize(row.country_code) === value || artist === value || song === value ||
      country.startsWith(value) || value.startsWith(country);
  });
  return matches.length === 1 ? matches[0] : null;
}

async function chooseSubmissionFromMessage(raw: string, options: any[], apiKey: string, model: string) {
  const exact = resolveSubmission(raw, options);
  if (exact || !raw.trim()) return exact;
  try {
    const result = await askOpenRouter(apiKey, model,
      "Выбери одного участника строго из переданного списка по сообщению пользователя. Сопоставляй страну, исполнителя и песню, включая свободную формулировку. Не угадывай, если вариантов несколько. Верни JSON {\"submissionId\":\"ТОЧНЫЙ ID ИЗ СПИСКА ИЛИ ПУСТАЯ СТРОКА\"}.",
      JSON.stringify({
        message: raw.slice(0, 1000),
        options: options.map((row: any) => ({ id: row.id, country: submissionCountry(row), artist: row.artist, song: row.song_title })),
      }));
    const id = String(result.submissionId || "");
    return options.find((row: any) => String(row.id) === id) || null;
  } catch (error) {
    console.warn("Submission selection AI fallback:", error);
    return null;
  }
}

async function activeVotingSeason(db: any, kind: "jury" | "televote") {
  const result = await db.from("seasons").select("id,season_number,title,status,jury_voting_open,jury_deadline,televote_open,televote_deadline")
    .eq("status", kind === "jury" ? "jury_voting" : "televoting")
    .eq(kind === "jury" ? "jury_voting_open" : "televote_open", true)
    .order("season_number", { ascending: false }).limit(1).maybeSingle();
  if (result.error) throw new Error("Не удалось проверить открытое голосование.");
  const season = result.data || null;
  if (!season) return null;
  const deadline = kind === "jury" ? season.jury_deadline : season.televote_deadline;
  if (deadline && Date.now() > Date.parse(deadline)) return null;
  return season;
}

async function getBallotTargets(db: any, seasonId: string, profileId: string, kind: "jury" | "televote") {
  const [submissionsResult, ownJuryResult, ownSubmissionResult] = await Promise.all([
    db.from("submissions").select("id,user_id,country_code,artist,song_title,countries(name)")
      .eq("season_id", seasonId).eq("status", "approved"),
    kind === "jury"
      ? db.from("season_jury").select("submission_id").eq("season_id", seasonId).eq("user_id", profileId).is("revoked_at", null).maybeSingle()
      : Promise.resolve({ data: null, error: null }),
    kind === "jury"
      ? db.from("submissions").select("id").eq("season_id", seasonId).eq("user_id", profileId).eq("status", "approved").maybeSingle()
      : Promise.resolve({ data: null, error: null }),
  ]);
  if (submissionsResult.error || ownJuryResult.error || ownSubmissionResult.error) {
    throw new Error("Не удалось загрузить список участников голосования.");
  }
  const submissions = submissionsResult.data || [];
  let ownId: string | null = null;
  if (kind === "jury") {
    if (!ownJuryResult.data) throw new Error("Ваш аккаунт не назначен в жюри этого сезона.");
    ownId = ownJuryResult.data.submission_id || ownSubmissionResult.data?.id || null;
  }
  const targets = submissions.filter((row: any) => kind !== "jury" ||
    (String(row.id) !== String(ownId) && String(row.user_id || "") !== String(profileId)));
  if (targets.length < 10) throw new Error("Для бюллетеня нужно минимум 10 доступных участников. Сейчас доступно: " + targets.length + ".");
  return { targets, ownId };
}

async function sendNumberedList(token: string, chatId: number, heading: string, rows: any[], formatter: (row: any, index: number) => string, maxChars = 3200) {
  const chunks: string[][] = [];
  let current: string[] = [];
  let currentLength = 0;
  rows.forEach((row, index) => {
    const line = formatter(row, index);
    if (current.length && currentLength + line.length + 1 > maxChars) {
      chunks.push(current);
      current = [];
      currentLength = 0;
    }
    current.push(line);
    currentLength += line.length + 1;
  });
  if (current.length || !chunks.length) chunks.push(current);
  for (let page = 0; page < chunks.length; page++) {
    const title = chunks.length > 1 ? heading + " · часть " + (page + 1) + "/" + chunks.length : heading;
    await sendText(token, chatId, title + "\n\n" + chunks[page].join("\n"));
  }
}

function formatTargets(targets: any[]) {
  return targets.map((row: any, index: number) =>
    (index + 1) + ". " + submissionCountry(row) + " — " + row.artist + " / " + row.song_title
  ).join("\n");
}

async function beginRegistration(db: any, profile: any, telegramId: number, token: string, chatId: number) {
  const season = await latestSeason(db);
  if (!season || season.status !== "registration" || !isOpenWindow(season.registration_opens_at, season.registration_closes_at)) {
    await sendText(token, chatId, "Сейчас регистрация SpringVision закрыта. Когда организатор откроет новый сезон, здесь появится возможность подать заявку.");
    return;
  }
  const existing = await db.from("submissions").select("id,status,artist,song_title,country_code")
    .eq("season_id", season.id).eq("user_id", profile.id).in("status", ["pending", "approved"]).maybeSingle();
  if (existing.error) throw new Error("Не удалось проверить существующую заявку.");
  if (existing.data) {
    await sendText(token, chatId, "У вас уже есть заявка на этот сезон:\n" + existing.data.country_code + " — " + existing.data.artist + " / " + existing.data.song_title + "\nСтатус: " + existing.data.status + ".\nПовторная активная заявка запрещена.");
    return;
  }
  const result = await listAvailableCountries(db, season.id, profile.id);
  if (!result.countries.length) throw new Error("Сейчас нет свободных стран для регистрации.");
  const state: Record<string, any> = {
    flow: "registration",
    step: (result.ownReservation || result.ownTemporaryReservation) ? "artist" : "country",
    data: {
      seasonId: season.id, seasonTitle: season.title,
      countryCode: result.ownReservation?.country_code || result.ownTemporaryReservation?.country_code || null,
      temporaryReservationExpiresAt: result.ownTemporaryReservation?.expires_at || null,
    },
    countryOptions: result.countries,
    countryReserved: Boolean(result.ownReservation || result.ownTemporaryReservation),
  };
  await saveSession(db, telegramId, profile.id, state);
  if (result.ownReservation) {
    await sendText(token, chatId, "Вы регистрируетесь в сезоне «" + season.title + "».\nВаша долгосрочная резервация закрепляет страну: " + result.countries[0].name + " (" + result.countries[0].code + ").\n\nКак называется исполнитель?");
  } else if (result.ownTemporaryReservation) {
    await sendText(token, chatId,
      "Вы регистрируетесь в сезоне «" + season.title + "».\nВаша бронь на 3 часа закрепляет страну: " +
      result.countries[0].name + " (" + result.countries[0].code + ").\n" +
      "Бронь действует до " + new Date(result.ownTemporaryReservation.expires_at).toLocaleString("ru-RU", { timeZone: "Europe/Moscow" }) +
      " (МСК). Вы также можете закончить регистрацию в Mini App.\n\nКак называется исполнитель?");
  } else {
    await sendText(token, chatId, "Регистрация в сезоне «" + season.title + "». Ниже перечислены доступные страны. Номер можно отправить отдельно.");
    await sendNumberedList(token, chatId, "Свободные страны", result.countries,
      (country: any, index: number) => (index + 1) + ". " + country.name + " (" + country.code + ")", 3200);
  }
}

async function beginTemporaryCountryReservation(db: any, profile: any, telegramId: number, token: string, chatId: number) {
  const season = await latestSeason(db);
  if (!season || season.status !== "registration" || !isOpenWindow(season.registration_opens_at, season.registration_closes_at)) {
    await sendText(token, chatId, "Сейчас регистрация закрыта. Забронировать страну можно только во время открытого приёма заявок.");
    return;
  }
  const existingSubmission = await db.from("submissions").select("id,country_code")
    .eq("season_id", season.id).eq("user_id", profile.id).in("status", ["pending", "approved"]).maybeSingle();
  if (existingSubmission.error) throw new Error("Не удалось проверить вашу текущую заявку.");
  if (existingSubmission.data) {
    await sendText(token, chatId, "У вас уже есть активная заявка в этом сезоне (" + existingSubmission.data.country_code + "). Бронировать вторую страну нельзя.");
    return;
  }
  const now = new Date().toISOString();
  const [ownTemp, ownLong] = await Promise.all([
    db.from("season_country_temporary_reservations")
      .select("country_code,expires_at").eq("season_id", season.id).eq("user_id", profile.id)
      .eq("status", "reserved").gt("expires_at", now).maybeSingle(),
    db.from("season_country_reservations")
      .select("country_code,target_season_id,expires_at").eq("user_id", profile.id)
      .eq("status", "reserved").maybeSingle(),
  ]);
  if (ownTemp.error || ownLong.error) throw new Error("Не удалось проверить ваши текущие резервации.");
  if (ownTemp.data) {
    const country = await db.from("countries").select("name").eq("code", ownTemp.data.country_code).maybeSingle();
    await sendText(token, chatId,
      "У вас уже забронирована страна " + (country.data?.name || ownTemp.data.country_code.toUpperCase()) +
      ". Она закреплена до " + new Date(ownTemp.data.expires_at).toLocaleString("ru-RU", { timeZone: "Europe/Moscow" }) +
      " (МСК). Продолжите регистрацию здесь или в Mini App. Для освобождения нажмите «Отменить бронь».");
    return;
  }
  if (ownLong.data && (!ownLong.data.expires_at || Date.parse(ownLong.data.expires_at) > Date.now())) {
    await sendText(token, chatId, ownLong.data.target_season_id === season.id
      ? "У вас уже есть долгосрочная резервация страны на этот сезон. Нажмите «Регистрация», чтобы использовать её."
      : "У вас уже есть резервация страны для другого сезона. Сначала используйте её или дождитесь освобождения.");
    return;
  }

  const available = await listAvailableCountries(db, season.id, profile.id);
  if (!available.countries.length) {
    await sendText(token, chatId, "Сейчас нет свободных стран для брони.");
    return;
  }
  const state = {
    flow: "country_reservation",
    step: "country",
    data: { seasonId: season.id, seasonTitle: season.title },
    countryOptions: available.countries,
  };
  await saveSession(db, telegramId, profile.id, state);
  await sendText(token, chatId,
    "Выберите свободную страну. После выбора она будет закреплена за вами на 3 часа.\n" +
    "В течение этого времени можно подать заявку как здесь, в текстовом боте, так и через Mini App.\n" +
    "Бронь не является заявкой и автоматически освободится по истечении срока.");
  await sendNumberedList(token, chatId, "Свободные страны для брони", available.countries,
    (country: any, index: number) => (index + 1) + ". " + country.name + " (" + country.code + ")", 3200);
}

async function finishTemporaryCountryReservation(db: any, profile: any, telegramId: number, token: string, chatId: number, state: any, raw: string, apiKey: string, model: string) {
  const country = await chooseCountryFromMessage(raw, state.countryOptions || [], apiKey, model);
  if (!country) {
    await sendText(token, chatId, "Не нашёл эту страну среди свободных. Отправьте номер из списка или точное название.");
    return;
  }
  const result = await db.rpc("reserve_springvision_country_3h", {
    p_season_id: state.data?.seasonId,
    p_user_id: profile.id,
    p_country_code: country.code,
  });
  if (result.error) {
    const message = String(result.error.message || "");
    if (/already has an active application/i.test(message)) throw new Error("У вас уже есть активная заявка в этом сезоне.");
    if (/already reserved|already booked|already occupied|already.*reservation/i.test(message)) throw new Error("Эта страна или ваша бронь уже занята. Обновите список и выберите другую.");
    throw new Error(message || "Не удалось забронировать страну.");
  }
  const row = Array.isArray(result.data) ? result.data[0] : result.data;
  if (!row?.expires_at) throw new Error("Бронь создана, но не удалось получить срок её действия. Проверьте раздел «Статус».");
  await saveSession(db, telegramId, profile.id, {});
  const deadline = new Date(row.expires_at).toLocaleString("ru-RU", { timeZone: "Europe/Moscow" });
  await sendText(token, chatId,
    "✅ Страна " + country.name + " (" + country.code + ") забронирована за вами до " + deadline + " (МСК).\n\n" +
    "Теперь вы можете нажать «Регистрация» в этом боте или открыть Mini App и отправить заявку от того же аккаунта. " +
    "После отправки заявки бронь автоматически закроется. Если передумали, нажмите «Отменить бронь».");
}

async function cancelTemporaryCountryReservation(db: any, profile: any, token: string, chatId: number) {
  const now = new Date().toISOString();
  const updated = await db.from("season_country_temporary_reservations")
    .update({ status: "cancelled", updated_at: now })
    .eq("user_id", profile.id).eq("status", "reserved").gt("expires_at", now)
    .select("id,season_id,country_code");
  if (updated.error) throw new Error("Не удалось отменить бронь: " + updated.error.message);
  if (!updated.data?.length) {
    await sendText(token, chatId, "У вас нет действующей временной брони.");
    return;
  }
  await db.from("audit_log").insert({
    actor_id: profile.id, action: "country_temporary_reservation_cancelled",
    entity_type: "country_temporary_reservation", entity_id: updated.data[0].id,
    details: { season_id: updated.data[0].season_id, country_code: updated.data[0].country_code }
  });
  await sendText(token, chatId, "Бронь отменена. Страна снова доступна остальным участникам.", KEYBOARD);
}

function buildVotingCountryKeyboard(state: any, page = 0) {
  const targets = Array.isArray(state.targets) ? state.targets : [];
  const votes = Array.isArray(state.data?.votes) ? state.data.votes : [];
  const alreadyUsed = new Set(votes.map((vote: any) => String(vote.submissionId)));
  const available = targets
    .map((row: any, index: number) => ({ row, index }))
    .filter((item: any) => !alreadyUsed.has(String(item.row.id)));
  const pageSize = 10;
  const pageCount = Math.max(1, Math.ceil(available.length / pageSize));
  const safePage = Math.max(0, Math.min(Number.isInteger(page) ? page : 0, pageCount - 1));
  const pageItems = available.slice(safePage * pageSize, (safePage + 1) * pageSize);
  const rows: any[] = [];
  for (let i = 0; i < pageItems.length; i += 2) {
    const row = pageItems.slice(i, i + 2).map((item: any) => {
      const country = submissionCountry(item.row);
      const shortName = country.length > 22 ? country.slice(0, 20) + "…" : country;
      const label = shortName + " · " + String(item.row.artist || "").slice(0, 18);
      return {
        text: label.slice(0, 60),
        callback_data: "vote_country:" + votes.length + ":" + item.index,
      };
    });
    rows.push(row);
  }
  if (pageCount > 1) {
    const nav: any[] = [];
    if (safePage > 0) nav.push({ text: "← Назад", callback_data: "vote_page:" + votes.length + ":" + (safePage - 1) });
    nav.push({ text: (safePage + 1) + "/" + pageCount, callback_data: "vote_page:" + votes.length + ":" + safePage });
    if (safePage < pageCount - 1) nav.push({ text: "Вперёд →", callback_data: "vote_page:" + votes.length + ":" + (safePage + 1) });
    rows.push(nav);
  }
  return { inline_keyboard: rows };
}

async function sendVotingCountryChooser(
  token: string,
  chatId: number,
  state: any,
  page = 0,
  editMessageId?: number
) {
  const votes = Array.isArray(state.data?.votes) ? state.data.votes : [];
  const point = POINTS[votes.length];
  if (!point) return;
  const keyboard = buildVotingCountryKeyboard(state, page);
  const availableCount = (state.targets || []).filter((row: any) =>
    !votes.some((vote: any) => String(vote.submissionId) === String(row.id))
  ).length;
  const message = "Выберите страну для " + point + " баллов.\n" +
    "Осталось доступных стран: " + availableCount + ".\n\n" +
    "Нажмите на страну ниже. Также можно написать страну, исполнителя или песню текстом.";
  if (editMessageId) {
    await telegramCall(token, "editMessageText", {
      chat_id: chatId,
      message_id: editMessageId,
      text: message,
      reply_markup: keyboard,
      disable_web_page_preview: true,
    });
  } else {
    await sendText(token, chatId, message, keyboard);
  }
}

async function beginVoting(db: any, profile: any, telegramId: number, token: string, chatId: number, kind: "jury" | "televote") {
  const season = await activeVotingSeason(db, kind);
  if (!season) {
    await sendText(token, chatId, kind === "jury" ? "Сейчас нет открытого голосования жюри." : "Сейчас нет открытого телеголосования.");
    return;
  }
  if (kind === "televote") {
    const already = await db.from("televote_ballots").select("id")
      .eq("season_id", season.id).eq("voter_id", profile.id).maybeSingle();
    if (already.error) throw new Error("Не удалось проверить предыдущий голос.");
    if (already.data) {
      await sendText(token, chatId, "Ваш голос в телеголосовании этого сезона уже принят. Повторно проголосовать нельзя.");
      return;
    }
  }
  let replaceExisting = false;
  if (kind === "jury") {
    const previousVotes = await db.from("jury_votes").select("is_random_fallback")
      .eq("season_id", season.id).eq("juror_id", profile.id).limit(10);
    if (previousVotes.error) throw new Error("Не удалось проверить ранее отправленные оценки жюри.");
    const priorRows = previousVotes.data || [];
    if (priorRows.some((row: any) => row.is_random_fallback)) {
      await sendText(token, chatId, "Для вашего места жюри уже назначены автоматические оценки. Этот бюллетень нельзя заменить.");
      return;
    }
    replaceExisting = priorRows.length > 0;
  }
  const result = await getBallotTargets(db, season.id, profile.id, kind);
  const state = {
    flow: kind, step: "target",
    data: { seasonId: season.id, seasonTitle: season.title, votes: [], replaceExisting, votingPage: 0 },
    targets: result.targets,
  };
  await saveSession(db, telegramId, profile.id, state);
  await sendText(token, chatId,
    (kind === "jury" ? "Голосование жюри" : "Телеголосование") + " · «" + season.title + "»\n\n" +
    "Распределите баллы по системе SpringVision: 12, 10, 8, 7, 6, 5, 4, 3, 2 и 1. " +
    "Для каждого балла выберите отдельную страну кнопкой ниже." +
    (replaceExisting ? "\n\n⚠️ У вас уже есть бюллетень. После подтверждения новые оценки заменят предыдущие." : ""));
  await sendVotingCountryChooser(token, chatId, state, 0);
}

function hasMediaSignature(bytes: Uint8Array, mime: string) {
  const ascii = (start: number, length: number) => String.fromCharCode(...bytes.slice(start, start + length));
  if (mime === "image/jpeg") return bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
  if (mime === "image/png") return bytes.length >= 8 && [0x89,0x50,0x4e,0x47,0x0d,0x0a,0x1a,0x0a].every((v, i) => bytes[i] === v);
  if (mime === "image/webp") return bytes.length >= 12 && ascii(0,4) === "RIFF" && ascii(8,4) === "WEBP";
  if (mime === "video/webm") return bytes.length >= 4 && [0x1a,0x45,0xdf,0xa3].every((v, i) => bytes[i] === v);
  if (mime === "video/mp4" || mime === "video/quicktime") return bytes.length >= 12 && ascii(4,4) === "ftyp";
  return false;
}

async function saveTelegramMedia(db: any, token: string, fileId: string, fileSize: number | null, role: "recap" | "photo", mimeHint: string | null, fileName: string | null, seasonId: string) {
  const maxBytes = role === "photo" ? 10 * 1024 * 1024 : 20 * 1024 * 1024;
  if (fileSize && fileSize > maxBytes) throw new Error(role === "photo" ? "Фото должно быть не больше 10 МБ." : "Текстовый бот не может скачать рекап больше 20 МБ из-за ограничения Telegram. Для файла до 50 МБ отправьте заявку через Mini App основного бота @SpringVisionnbot.");
  const info = await telegramCall(token, "getFile", { file_id: fileId });
  const reportedSize = Number(info.file_size || fileSize || 0);
  if (reportedSize > maxBytes) throw new Error(role === "photo" ? "Фото должно быть не больше 10 МБ." : "Текстовый бот не может скачать рекап больше 20 МБ из-за ограничения Telegram. Для файла до 50 МБ отправьте заявку через Mini App основного бота @SpringVisionnbot.");
  const filePath = String(info.file_path || "");
  if (!filePath) throw new Error("Telegram не вернул путь к файлу.");
  const downloaded = await fetch("https://api.telegram.org/file/bot" + token + "/" + filePath);
  if (!downloaded.ok) throw new Error("Не удалось скачать вложение из Telegram.");
  const contentLength = Number(downloaded.headers.get("content-length") || 0);
  if (contentLength > maxBytes) throw new Error("Файл превышает допустимый размер.");
  const bytes = new Uint8Array(await downloaded.arrayBuffer());
  if (!bytes.length || bytes.length > maxBytes) throw new Error("Файл пустой или превышает допустимый размер.");
  const extension = (fileName || filePath).toLowerCase().split(".").pop() || "";
  let mime = (mimeHint || downloaded.headers.get("content-type") || "").split(";")[0].toLowerCase();
  const byExtension: Record<string, string> = role === "recap"
    ? { mp4: "video/mp4", m4v: "video/mp4", webm: "video/webm", mov: "video/quicktime" }
    : { jpg: "image/jpeg", jpeg: "image/jpeg", png: "image/png", webp: "image/webp" };
  const allowed = role === "recap" ? ["video/mp4", "video/webm", "video/quicktime"] : ["image/jpeg", "image/png", "image/webp"];
  if (!allowed.includes(mime) && byExtension[extension]) mime = byExtension[extension];
  if (!allowed.includes(mime)) throw new Error(role === "photo"
    ? "Поддерживаются только фотографии JPG, PNG или WebP."
    : "Для рекапа отправьте видео MP4, WebM или MOV.");
  if (!hasMediaSignature(bytes, mime)) {
    throw new Error("Содержимое файла не соответствует заявленному формату. Экспортируйте файл заново и отправьте его повторно.");
  }
  const ext = role === "recap"
    ? (mime === "video/webm" ? "webm" : mime === "video/quicktime" ? "mov" : "mp4")
    : (mime === "image/png" ? "png" : mime === "image/webp" ? "webp" : "jpg");
  const folder = role === "recap" ? "recaps" : "performer-photos";
  const path = folder + "/" + seasonId + "/" + crypto.randomUUID() + "." + ext;
  const saved = await db.storage.from(BUCKET).upload(path, new Blob([bytes], { type: mime }), { contentType: mime, upsert: false });
  if (saved.error) throw new Error("Не удалось сохранить вложение: " + saved.error.message);
  return path;
}

function attachmentFromMessage(message: any, role: "recap" | "photo") {
  if (role === "recap") {
    if (message.video) return { fileId: String(message.video.file_id), fileSize: Number(message.video.file_size || 0) || null, mime: String(message.video.mime_type || "video/mp4"), fileName: null, duration: Number(message.video.duration || 0) || null };
    if (message.document) return { fileId: String(message.document.file_id), fileSize: Number(message.document.file_size || 0) || null, mime: String(message.document.mime_type || ""), fileName: typeof message.document.file_name === "string" ? message.document.file_name : null, duration: null };
    return null;
  }
  if (Array.isArray(message.photo) && message.photo.length) {
    const photo = message.photo[message.photo.length - 1];
    return { fileId: String(photo.file_id), fileSize: Number(photo.file_size || 0) || null, mime: "image/jpeg", fileName: null };
  }
  if (message.document) return { fileId: String(message.document.file_id), fileSize: Number(message.document.file_size || 0) || null, mime: String(message.document.mime_type || ""), fileName: typeof message.document.file_name === "string" ? message.document.file_name : null };
  return null;
}

async function submitRegistration(db: any, profile: any, token: string, state: any) {
  const data = state.data || {};

  const existing = await db.from("submissions")
    .select("id,status,country_code,artist,song_title,performance_url")
    .eq("season_id", data.seasonId)
    .eq("user_id", profile.id)
    .in("status", ["pending", "approved"])
    .maybeSingle();
  if (existing.error) throw new Error("Не удалось проверить существующую заявку.");
  if (existing.data) {
    const sameSubmission =
      existing.data.country_code === data.countryCode &&
      existing.data.artist === data.artist &&
      existing.data.song_title === data.songTitle &&
      existing.data.performance_url === data.performanceUrl;
    if (sameSubmission) return { ...existing.data, alreadyExists: true };
    throw new Error("У вас уже есть активная заявка в этом сезоне. Повторную заявку отправить нельзя.");
  }

  let recapPath: string | null = null;
  let photoPath: string | null = null;
  try {
    recapPath = await saveTelegramMedia(
      db, token, data.recap.fileId, data.recap.fileSize, "recap",
      data.recap.mime, data.recap.fileName || null, data.seasonId
    );
    photoPath = await saveTelegramMedia(
      db, token, data.performerPhoto.fileId, data.performerPhoto.fileSize, "photo",
      data.performerPhoto.mime, data.performerPhoto.fileName || null, data.seasonId
    );

    const saved = await db.rpc("submit_springvision_assistant_registration", {
      p_season_id: data.seasonId,
      p_user_id: profile.id,
      p_country_code: data.countryCode,
      p_artist: data.artist,
      p_song_title: data.songTitle,
      p_performance_url: data.performanceUrl,
      p_recap_storage_path: recapPath,
      p_performer_photo_storage_path: photoPath,
    });

    if (saved.error) {
      const message = String(saved.error.message || "");
      if (/registration is closed/i.test(message)) {
        throw new Error("Регистрация закрылась до завершения отправки. Заявка не была принята.");
      }
      if (/active application already exists|already assigned|reserved by another|reservation|already has an active application/i.test(message) || saved.error.code === "23505") {
        throw new Error("Заявка не отправлена: аккаунт, страна или песня уже заняты либо изменилась резервация.");
      }
      throw new Error("Не удалось сохранить заявку. Нажмите «Продолжить», чтобы проверить состояние регистрации.");
    }

    const row = Array.isArray(saved.data) ? saved.data[0] : saved.data;
    if (row?.id) return row;

    const recovered = await db.from("submissions").select("id,status")
      .eq("season_id", data.seasonId).eq("user_id", profile.id)
      .eq("recap_storage_path", recapPath).eq("performer_photo_storage_path", photoPath)
      .maybeSingle();
    if (!recovered.error && recovered.data) return recovered.data;
    throw new Error("Не удалось получить подтверждение сохранения заявки. Проверьте раздел «Статус».");
  } catch (error) {
    const recovered = recapPath && photoPath
      ? await db.from("submissions").select("id,status")
          .eq("season_id", data.seasonId).eq("user_id", profile.id)
          .eq("recap_storage_path", recapPath).eq("performer_photo_storage_path", photoPath)
          .maybeSingle()
      : { data: null, error: null };
    if (!recovered.error && recovered.data) return recovered.data;

    const removable: string[] = [];
    for (const [path, column] of [
      [recapPath, "recap_storage_path"],
      [photoPath, "performer_photo_storage_path"],
    ] as Array<[string | null, string]>) {
      if (!path) continue;
      const reference = await db.from("submissions").select("id").eq(column, path).limit(1).maybeSingle();
      if (!reference.error && !reference.data) removable.push(path);
    }
    if (removable.length) {
      const removed = await db.storage.from(BUCKET).remove(removable);
      if (removed.error) console.error("Could not remove unreferenced assistant uploads:", removed.error.message);
    }
    throw error;
  }
}

async function saveVotingBallot(db: any, profile: any, kind: "jury" | "televote", state: any) {
  const seasonId = String(state.data?.seasonId || "");
  const votes = Array.isArray(state.data?.votes) ? state.data.votes : [];
  if (votes.length !== 10 || votes.map((v: any) => Number(v.points)).sort((a: number, b: number) => b - a).join(",") !== POINTS.join(",")) {
    throw new Error("Бюллетень должен содержать все оценки 12, 10 и от 8 до 1 ровно по одному разу.");
  }
  if (new Set(votes.map((v: any) => String(v.submissionId))).size !== 10) {
    throw new Error("Одной стране нельзя присвоить два набора баллов.");
  }

  const rpcName = kind === "jury"
    ? "replace_springvision_jury_ballot"
    : "submit_springvision_televote_ballot";
  const args = kind === "jury"
    ? {
        p_season_id: seasonId,
        p_juror_id: profile.id,
        p_votes: votes.map((v: any) => ({ submissionId: v.submissionId, points: Number(v.points) })),
      }
    : {
        p_season_id: seasonId,
        p_voter_id: profile.id,
        p_votes: votes.map((v: any) => ({ submissionId: v.submissionId, points: Number(v.points) })),
      };

  const result = await db.rpc(rpcName, args);
  if (result.error) {
    const message = String(result.error.message || "");
    if (/voting is closed|televoting is closed|jury voting is closed/i.test(message)) {
      throw new Error(kind === "jury" ? "Голосование жюри уже закрыто." : "Телеголосование уже закрыто.");
    }
    if (/automatic fallback/i.test(message)) {
      throw new Error("Для вашего места жюри уже назначены автоматические оценки. Их нельзя заменить.");
    }
    if (/not active|not assigned|right to vote|cannot vote for/i.test(message)) {
      throw new Error("Не удалось подтвердить ваше право голоса или обнаружена попытка голосовать за свою заявку.");
    }
    if (/already been submitted/i.test(message) || result.error.code === "23505") {
      throw new Error("Ваш голос в этом телеголосовании уже принят.");
    }
    if (/approved submission|different targets|score set/i.test(message)) {
      throw new Error("Бюллетень содержит недоступные заявки или некорректное распределение баллов.");
    }
    throw new Error("Не удалось сохранить бюллетень. Проверьте статус голосования и попробуйте ещё раз.");
  }
}

async function handleRegistration(db: any, profile: any, token: string, chatId: number, telegramId: number, state: any, message: any, text: string, apiKey: string, model: string) {
  const data = state.data || {};
  const command = normalize(text);

  if (["назад", "предыдущий шаг", "вернуться"].includes(command)) {
    const previous: Record<string, string> = {
      song: "artist",
      performanceurl: "song",
      verify: "performanceUrl",
      recap: "verify",
      photo: "recap",
      confirm: "photo",
    };
    if (state.step === "artist" && !state.countryReserved) previous.artist = "country";
    const next = previous[String(state.step || "").toLowerCase()];
    if (!next) {
      await sendText(token, chatId, state.step === "artist"
        ? "Страна закреплена вашей резервацией, изменить её нельзя."
        : "Это первый шаг. Назад возвращаться некуда.");
      return;
    }
    const invalidated: Record<string, string[]> = {
      country: ["countryCode", "artist", "songTitle", "performanceUrl", "youtubeMetadata", "identityVerification", "recap", "performerPhoto"],
      artist: ["artist", "songTitle", "performanceUrl", "youtubeMetadata", "identityVerification", "recap", "performerPhoto"],
      song: ["songTitle", "performanceUrl", "youtubeMetadata", "identityVerification", "recap", "performerPhoto"],
      performanceUrl: ["performanceUrl", "youtubeMetadata", "identityVerification", "recap", "performerPhoto"],
      // Going back from the recap keeps the already completed AI check visible.
      verify: ["recap", "performerPhoto"],
      recap: ["recap", "performerPhoto"],
      photo: ["performerPhoto"],
    };
    for (const key of invalidated[next] || []) delete data[key];
    state.data = data;
    state.step = next;
    await saveSession(db, telegramId, profile.id, state);
    const prompts: Record<string, string> = {
      country: "Выберите свободную страну по номеру или названию.",
      artist: "Введите имя исполнителя.",
      song: "Введите название песни.",
      performanceUrl: "Пришлите ссылку на видео YouTube.",
      verify: "Проверьте результат ИИ. Ответьте «Подтвердить» или выберите, что изменить.",
      recap: "Повторно отправьте рекап как видео.",
      photo: "Повторно отправьте фотографию исполнителя.",
    };
    await sendText(token, chatId, "Возвращаемся на предыдущий шаг. " + prompts[next]);
    if (next === "country") {
      await sendNumberedList(token, chatId, "Свободные страны", state.countryOptions || [],
        (country: any, index: number) => (index + 1) + ". " + country.name + " (" + country.code + ")", 3200);
    }
    if (next === "verify") {
      const metadata = data.youtubeMetadata;
      const verification = data.identityVerification;
      await sendText(token, chatId,
        "Исполнитель: " + String(data.artist || "") +
        "\nПесня: " + String(data.songTitle || "") +
        "\nПроверка ИИ: " + verificationLabel(verification) +
        (verification?.reason ? "\nКомментарий: " + verification.reason : "") +
        (metadata ? "\nВидео YouTube: " + metadata.title + " · канал: " + metadata.author : "\nМетаданные YouTube недоступны") +
        "\n\nИсходное написание не изменялось. Ответьте «Подтвердить» или выберите, что изменить.");
    }
    return;
  }

  if (["отмена", "cancel"].includes(command)) return cancelFlow(db, profile, telegramId, token, chatId);

  if (state.step === "country") {
    if (["помощь", "help", "не понимаю", "что писать", "как это сделать"].includes(command)) {
      await sendText(token, chatId, "Выберите свободную страну по номеру или напишите её официальное название. Можно использовать код страны из скобок.");
      return;
    }
    const country = await chooseCountryFromMessage(text, state.countryOptions || [], apiKey, model);
    if (!country) {
      await sendText(token, chatId, "Не нашёл эту страну среди свободных. Отправьте номер из списка или точное название.");
      return;
    }
    data.countryCode = country.code;
    state.data = data;
    state.step = "artist";
    await saveSession(db, telegramId, profile.id, state);
    await sendText(token, chatId, "Страна: " + country.name + ".\n\nКак называется исполнитель? Напишите имя в исходном написании.");
    return;
  }

  if (state.step === "artist") {
    if (["помощь", "help"].includes(command)) {
      await sendText(token, chatId, "Напишите точное имя или сценическое имя исполнителя. До 120 символов. Я сохраню написание без автокоррекции.");
      return;
    }
    const value = String(text || "").trim();
    if (!value || value.length > 120) {
      await sendText(token, chatId, "Укажите имя исполнителя одним сообщением (до 120 символов).");
      return;
    }
    data.artist = value;
    delete data.songTitle;
    delete data.performanceUrl;
    delete data.youtubeMetadata;
    delete data.identityVerification;
    delete data.recap;
    delete data.performerPhoto;
    state.data = data;
    state.step = "song";
    await saveSession(db, telegramId, profile.id, state);
    await sendText(token, chatId, "Название песни? Напишите его в исходном написании. ИИ проверит соответствие, но не будет переписывать текст.");
    return;
  }

  if (state.step === "song") {
    if (["помощь", "help"].includes(command)) {
      await sendText(token, chatId, "Укажите точное название композиции, до 160 символов. Регистр, диакритика и оригинальное написание будут сохранены.");
      return;
    }
    const value = String(text || "").trim();
    if (!value || value.length > 160) {
      await sendText(token, chatId, "Укажите название песни одним сообщением (до 160 символов).");
      return;
    }
    data.songTitle = value;
    delete data.performanceUrl;
    delete data.youtubeMetadata;
    delete data.identityVerification;
    delete data.recap;
    delete data.performerPhoto;
    state.data = data;
    state.step = "performanceUrl";
    await saveSession(db, telegramId, profile.id, state);
    await sendText(token, chatId, "Пришлите прямую ссылку на видео выступления или клипа на YouTube.");
    return;
  }

  if (state.step === "performanceUrl") {
    if (["помощь", "help"].includes(command)) {
      await sendText(token, chatId, "Нужна прямая ссылка именно на ролик YouTube: youtube.com/watch?v=…, youtu.be/… или youtube.com/shorts/….");
      return;
    }
    const rawUrl = String(text || "").trim();
    if (!rawUrl || rawUrl.length > 2048) {
      await sendText(token, chatId, "Отправьте одну полную ссылку YouTube длиной до 2048 символов.");
      return;
    }
    let url: URL | null = null;
    try { url = new URL(rawUrl); } catch { url = null; }
    if (!url || !["http:", "https:"].includes(url.protocol)) {
      await sendText(token, chatId, "Это не похоже на ссылку. Отправьте полный URL, начинающийся с https://.");
      return;
    }
    const host = url.hostname.toLowerCase();
    const isYoutubeHost = host === "youtu.be" || host === "youtube.com" ||
      host.endsWith(".youtube.com") || host === "youtube-nocookie.com" ||
      host.endsWith(".youtube-nocookie.com");
    const hasVideoId = host === "youtu.be"
      ? url.pathname.split("/").filter(Boolean).length === 1
      : Boolean(url.searchParams.get("v")) || /^\/(embed|shorts|live)\/[^/?#]+/.test(url.pathname);
    if (!isYoutubeHost || !hasVideoId || url.username || url.password) {
      await sendText(token, chatId, "Нужна прямая ссылка именно на видео YouTube: youtube.com/watch?v=…, youtu.be/… или youtube.com/shorts/…. Канал или главная страница не подойдут.");
      return;
    }

    data.performanceUrl = url.toString();
    delete data.youtubeMetadata;
    delete data.identityVerification;
    state.data = data;
    await sendText(token, chatId, "Сверяю исполнителя и название песни с данными YouTube и знаниями ИИ. Исходные строки остаются без изменений.");

    const metadata = await getYoutubeMetadata(data.performanceUrl);
    const verification = await verifyArtistAndSong(apiKey, model, data.artist, data.songTitle, metadata);
    data.youtubeMetadata = metadata;
    data.identityVerification = verification;
    state.data = data;
    state.step = "verify";
    await saveSession(db, telegramId, profile.id, state);

    await sendText(token, chatId,
      "Проверка музыкальной заявки\n\n" +
      "Исполнитель: " + data.artist +
      "\nПесня: " + data.songTitle +
      "\nРезультат ИИ: " + verificationLabel(verification) +
      (verification.reason ? "\nКомментарий: " + verification.reason : "") +
      (metadata ? "\n\nНазвание ролика: " + metadata.title + "\nКанал YouTube: " + metadata.author : "\n\nМетаданные YouTube получить не удалось.") +
      "\n\nЯ не исправлял, не переводил и не переписывал имя или название. " +
      "Ответьте «Подтвердить», чтобы оставить исходные данные, либо напишите «Изменить исполнителя», «Изменить песню» или «Изменить ссылку».");
    return;
  }

  if (state.step === "verify") {
    if (["подтвердить", "подтверждаю", "продолжить", "continue", "оставить как есть", "да", "верно"].includes(command)) {
      state.step = "recap";
      await saveSession(db, telegramId, profile.id, state);
      await sendText(token, chatId, "Исходные данные подтверждены и оставлены без изменений. Отправьте рекап MP4, WebM или MOV до 20 МБ. Файлы до 50 МБ можно загрузить через Mini App основного бота @SpringVisionnbot.");
      return;
    }
    if (["изменить исполнителя", "исполнитель"].includes(command)) {
      for (const key of ["artist", "songTitle", "performanceUrl", "youtubeMetadata", "identityVerification", "recap", "performerPhoto"]) delete data[key];
      state.data = data;
      state.step = "artist";
      await saveSession(db, telegramId, profile.id, state);
      await sendText(token, chatId, "Введите имя исполнителя заново. Я сохраню его ровно в том написании, которое вы отправите.");
      return;
    }
    if (["изменить песню", "песня", "изменить название"].includes(command)) {
      for (const key of ["songTitle", "performanceUrl", "youtubeMetadata", "identityVerification", "recap", "performerPhoto"]) delete data[key];
      state.data = data;
      state.step = "song";
      await saveSession(db, telegramId, profile.id, state);
      await sendText(token, chatId, "Введите название песни заново. Я сохраню его ровно в том написании, которое вы отправите.");
      return;
    }
    if (["изменить ссылку", "ссылка", "изменить видео"].includes(command)) {
      for (const key of ["performanceUrl", "youtubeMetadata", "identityVerification", "recap", "performerPhoto"]) delete data[key];
      state.data = data;
      state.step = "performanceUrl";
      await saveSession(db, telegramId, profile.id, state);
      await sendText(token, chatId, "Пришлите другую прямую ссылку на видео YouTube.");
      return;
    }
    await sendText(token, chatId, "Ответьте «Подтвердить» или выберите, что изменить: «Изменить исполнителя», «Изменить песню», «Изменить ссылку».");
    return;
  }

  if (state.step === "recap") {
    const file = attachmentFromMessage(message, "recap");
    if (!file) {
      await sendText(token, chatId, "Жду рекап в формате MP4, WebM или MOV. Можно отправить как видео или как документ. Лимит этого бота — 20 МБ; файлы до 50 МБ загружайте через Mini App @SpringVisionnbot.");
      return;
    }
    if (file.fileSize && file.fileSize > 20 * 1024 * 1024) {
      await sendText(token, chatId, "Этот файл больше 20 МБ. Текстовый бот не может скачать его из-за ограничения Telegram. Для рекапа до 50 МБ отправьте заявку через Mini App основного бота @SpringVisionnbot.");
      return;
    }
    data.recap = file;
    state.data = data;
    state.step = "photo";
    await saveSession(db, telegramId, profile.id, state);
    await sendText(token, chatId, "Рекап принят. Теперь отправьте фотографию исполнителя (JPG, PNG или WebP).");
    return;
  }

  if (state.step === "photo") {
    const file = attachmentFromMessage(message, "photo");
    if (!file) {
      await sendText(token, chatId, "Жду фотографию исполнителя. Отправьте обычное фото или файл JPG/PNG/WebP.");
      return;
    }
    if (file.fileSize && file.fileSize > 10 * 1024 * 1024) {
      await sendText(token, chatId, "Фото больше 10 МБ. Уменьшите его и отправьте снова.");
      return;
    }
    data.performerPhoto = file;
    state.data = data;
    state.step = "confirm";
    await saveSession(db, telegramId, profile.id, state);
    const country = (state.countryOptions || []).find((c: any) => c.code === data.countryCode);
    await sendText(token, chatId,
      "Проверьте заявку:\n\nСезон: " + data.seasonTitle +
      "\nСтрана: " + (country?.name || data.countryCode) +
      "\nИсполнитель: " + data.artist +
      "\nПесня: " + data.songTitle +
      "\nВидео: " + data.performanceUrl +
      "\nПроверка ИИ: " + verificationLabel(data.identityVerification) +
      (data.identityVerification?.reason ? "\nКомментарий ИИ: " + data.identityVerification.reason : "") +
      "\nРекап: прикреплён\nФото: прикреплено\n\nОтправить заявку на модерацию? Ответьте «Подтвердить» или «Отмена».");
    return;
  }

  if (state.step === "confirm") {
    if (["отмена", "нет", "не отправлять", "cancel"].includes(command)) return cancelFlow(db, profile, telegramId, token, chatId);
    if (!["да", "подтвердить", "отправить", "подтверждаю", "yes"].includes(command)) {
      await sendText(token, chatId, "Ответьте «Подтвердить», чтобы отправить заявку, или «Отмена», чтобы отказаться.");
      return;
    }
    await sendText(token, chatId, "Проверяю данные и загружаю вложения…");
    const result = await submitRegistration(db, profile, token, state);
    await saveSession(db, telegramId, profile.id, {});
    if (result.alreadyExists) {
      await sendText(token, chatId, "ℹ️ Такая заявка уже существует. Новая запись не создавалась.\nНомер записи: " + result.id + "\nСтатус: " + result.status + ".");
    } else {
      await sendText(token, chatId, "✅ Заявка отправлена на модерацию.\nНомер записи: " + result.id + "\nСтатус: " + result.status + ".\n\nОрганизаторы рассмотрят её в панели SpringVision.");
    }
    return;
  }

  await sendText(token, chatId, "Не удалось определить текущий шаг регистрации. Нажмите «Продолжить» или «Отмена».");
}

async function advanceVotingAfterSelection(
  db: any,
  profile: any,
  token: string,
  chatId: number,
  telegramId: number,
  state: any,
  selected: any
) {
  const votes = Array.isArray(state.data?.votes) ? state.data.votes : [];
  if (votes.some((vote: any) => String(vote.submissionId) === String(selected.id))) {
    await sendText(token, chatId, "Эта страна уже получила другую оценку в вашем бюллетене. Выберите другую.");
    state.step = "target";
    delete state.data.pendingSelection;
    await saveSession(db, telegramId, profile.id, state);
    return;
  }
  const point = POINTS[votes.length];
  if (!point) throw new Error("Все оценки уже распределены. Подтвердите бюллетень.");
  votes.push({ submissionId: selected.id, points: point });
  state.data.votes = votes;
  delete state.data.pendingSelection;

  if (votes.length < 10) {
    state.step = "target";
    await saveSession(db, telegramId, profile.id, state);
    await sendText(token, chatId,
      "✅ Выбор принят: " + submissionCountry(selected) + " — " + selected.artist + " / " + selected.song_title +
      " получает " + point + " баллов.");
    await sendVotingCountryChooser(token, chatId, state, 0);
    return;
  }

  state.step = "confirm";
  await saveSession(db, telegramId, profile.id, state);
  const summary = votes.map((vote: any) => {
    const row = (state.targets || []).find((item: any) => String(item.id) === String(vote.submissionId));
    return vote.points + " — " + (row
      ? submissionCountry(row) + " — " + row.artist + " / " + row.song_title
      : "Участник");
  }).join("\n");
  await sendText(token, chatId,
    "Ваш бюллетень:\n\n" + summary + "\n\n" +
    (state.flow === "jury" ? "Подтвердить отправку оценок жюри?" : "Подтвердить отправку телеголоса?") +
    "\n\nПосле подтверждения голос будет сохранён в системе SpringVision.");
}


async function handleVotingCountryCallback(
  db: any,
  profile: any,
  token: string,
  chatId: number,
  telegramId: number,
  stage: number,
  targetIndex: number,
  callbackMessage?: any
) {
  const state = await getSession(db, telegramId, profile.id);
  if (!["jury", "televote"].includes(String(state.flow || "")) || state.step !== "target") {
    await sendText(token, chatId, "Этот выбор уже обработан или устарел. Нажмите «Продолжить», чтобы восстановить бюллетень.");
    return;
  }
  const votes = Array.isArray(state.data?.votes) ? state.data.votes : [];
  if (stage !== votes.length) {
    await sendText(token, chatId, "Эта кнопка относится к предыдущему шагу и уже не действует. Выберите страну для текущих баллов.");
    await sendVotingCountryChooser(token, chatId, state, 0);
    return;
  }
  const expectedPoint = POINTS[votes.length];
  const selected = (state.targets || [])[targetIndex];
  if (!expectedPoint || !selected) {
    await sendText(token, chatId, "Кнопка выбора устарела. Выберите страну в актуальном списке.");
    await sendVotingCountryChooser(token, chatId, state, 0);
    return;
  }
  if (votes.some((vote: any) => String(vote.submissionId) === String(selected.id))) {
    await sendText(token, chatId, "Эта страна уже получила оценку. Выберите другую.");
    await sendVotingCountryChooser(token, chatId, state, 0);
    return;
  }
  if (callbackMessage?.message_id) {
    try {
      await telegramCall(token, "editMessageReplyMarkup", {
        chat_id: chatId,
        message_id: callbackMessage.message_id,
        reply_markup: { inline_keyboard: [] },
      });
    } catch (error) {
      console.warn("Could not remove old country selector buttons:", error);
    }
  }
  await advanceVotingAfterSelection(db, profile, token, chatId, telegramId, state, selected);
}

async function handleVotingPageCallback(
  db: any,
  profile: any,
  token: string,
  chatId: number,
  telegramId: number,
  stage: number,
  page: number,
  callbackMessage?: any
) {
  const state = await getSession(db, telegramId, profile.id);
  if (!["jury", "televote"].includes(String(state.flow || "")) || state.step !== "target") {
    await sendText(token, chatId, "Список выбора уже закрыт или устарел. Нажмите «Продолжить», чтобы восстановить бюллетень.");
    return;
  }
  const votes = Array.isArray(state.data?.votes) ? state.data.votes : [];
  if (stage !== votes.length) {
    await sendText(token, chatId, "Эта страница относится к предыдущему шагу. Открываю актуальный список.");
    await sendVotingCountryChooser(token, chatId, state, 0);
    return;
  }
  const availableCount = (state.targets || []).filter((row: any) =>
    !votes.some((vote: any) => String(vote.submissionId) === String(row.id))
  ).length;
  const pageCount = Math.max(1, Math.ceil(availableCount / 10));
  const safePage = Math.max(0, Math.min(page, pageCount - 1));
  state.data.votingPage = safePage;
  await saveSession(db, telegramId, profile.id, state);
  if (callbackMessage?.message_id) {
    await sendVotingCountryChooser(token, chatId, state, safePage, callbackMessage.message_id);
  } else {
    await sendVotingCountryChooser(token, chatId, state, safePage);
  }
}

async function handleVotingSelectionCallback(
  db: any,
  profile: any,
  token: string,
  chatId: number,
  telegramId: number,
  accepted: boolean,
  callbackMessage?: any
) {
  const state = await getSession(db, telegramId, profile.id);
  if (!["jury", "televote"].includes(String(state.flow || "")) || state.step !== "target_confirm") {
    await sendText(token, chatId, "Этот выбор уже обработан или устарел. Продолжите голосование через «Продолжить».");
    return;
  }

  const pending = state.data?.pendingSelection;
  const selected = (state.targets || []).find((row: any) => String(row.id) === String(pending?.submissionId));
  const votes = Array.isArray(state.data?.votes) ? state.data.votes : [];
  if (!pending || !selected || Number(pending.points) !== POINTS[votes.length]) {
    delete state.data.pendingSelection;
    state.step = "target";
    await saveSession(db, telegramId, profile.id, state);
    await sendText(token, chatId, "Предложение выбора устарело. Напишите страну, исполнителя или название песни ещё раз.");
    return;
  }

  if (callbackMessage?.message_id) {
    try {
      await telegramCall(token, "editMessageReplyMarkup", {
        chat_id: chatId,
        message_id: callbackMessage.message_id,
        reply_markup: { inline_keyboard: [] },
      });
    } catch (error) {
      console.warn("Could not remove processed vote correction buttons:", error);
    }
  }

  if (!accepted) {
    delete state.data.pendingSelection;
    state.step = "target";
    await saveSession(db, telegramId, profile.id, state);
    await sendText(token, chatId,
      "Понял, не засчитываю этот вариант. Баллы не начислены. Выберите правильную страну кнопкой ниже или напишите её текстом.");
    await sendVotingCountryChooser(token, chatId, state, 0);
    return;
  }

  await advanceVotingAfterSelection(db, profile, token, chatId, telegramId, state, selected);
}

async function handleVoting(
  db: any,
  profile: any,
  token: string,
  chatId: number,
  telegramId: number,
  state: any,
  text: string,
  apiKey: string,
  model: string
) {
  const command = normalize(text);

  if (state.step === "target_confirm") {
    if (["верно", "да", "подтвердить", "подтверждаю", "yes", "correct"].includes(command)) {
      return handleVotingSelectionCallback(db, profile, token, chatId, telegramId, true);
    }
    if (["не верно", "неверно", "нет", "не так", "wrong", "no"].includes(command)) {
      return handleVotingSelectionCallback(db, profile, token, chatId, telegramId, false);
    }
    if (["отмена", "cancel"].includes(command)) return cancelFlow(db, profile, telegramId, token, chatId);
    await sendText(token, chatId, "Подтвердите предложенный вариант кнопкой «Верно» или отклоните кнопкой «Не верно».");
    return;
  }

  if (["назад", "предыдущий шаг", "вернуться"].includes(command)) {
    const votes = Array.isArray(state.data.votes) ? state.data.votes : [];
    if (!votes.length) {
      await sendText(token, chatId, "Это первый голос в бюллетене. Назад возвращаться некуда.");
      return;
    }
    const removed = votes.pop();
    state.data.votes = votes;
    state.step = "target";
    await saveSession(db, telegramId, profile.id, state);
    await sendText(token, chatId, "Последняя оценка отменена (" + removed.points + " баллов). Теперь выберите страну для " + POINTS[votes.length] + " баллов по списку выше.");
    return;
  }

  if (state.step === "confirm") {
    const answer = command;
    if (["отмена", "нет", "не отправлять", "cancel"].includes(answer)) return cancelFlow(db, profile, telegramId, token, chatId);
    if (!["да", "подтвердить", "отправить", "подтверждаю", "yes"].includes(answer)) {
      await sendText(token, chatId, "Ответьте «Подтвердить», чтобы сохранить бюллетень, или «Отмена», чтобы отказаться.");
      return;
    }
    await sendText(token, chatId, "Повторно проверяю открытое голосование и право голоса…");
    const kind = state.flow === "jury" ? "jury" : "televote";
    await saveVotingBallot(db, profile, kind, state);
    await saveSession(db, telegramId, profile.id, {});
    await sendText(token, chatId, kind === "jury"
      ? "✅ Оценки жюри приняты и сохранены. Спасибо за участие!"
      : "✅ Ваш телеголос принят. Он также будет недоступен для повторной отправки в Mini App. Спасибо за участие!");
    return;
  }

  if (state.step !== "target") {
    await sendText(token, chatId, "Сценарий голосования повреждён. Нажмите «Продолжить» или «Отмена».");
    return;
  }

  if (["помощь", "help", "не понимаю", "что писать", "как это сделать"].includes(command)) {
    const point = POINTS[(state.data.votes || []).length];
    await sendText(token, chatId, "Сейчас выбирается страна для " + point + " баллов. Напишите номер, страну, имя исполнителя или название песни из списка в начале голосования.");
    return;
  }

  const targets = state.targets || [];
  const exact = resolveSubmission(text, targets);
  const selected = exact || await chooseSubmissionFromMessage(text, targets, apiKey, model);
  if (!selected) {
    await sendText(token, chatId, "Не смог уверенно сопоставить сообщение с участником. Попробуйте номер из списка или напишите название страны, исполнителя либо песни чуть точнее.");
    return;
  }

  const votes = Array.isArray(state.data?.votes) ? state.data.votes : [];
  if (votes.some((vote: any) => String(vote.submissionId) === String(selected.id))) {
    await sendText(token, chatId, "Эта страна уже получила другую оценку в вашем бюллетене. Выберите другую.");
    return;
  }

  if (!exact) {
    const point = POINTS[votes.length];
    state.data.pendingSelection = {
      submissionId: String(selected.id),
      points: point,
      originalText: String(text || "").slice(0, 300),
    };
    state.step = "target_confirm";
    await saveSession(db, telegramId, profile.id, state);
    const display = submissionCountry(selected) + " — " + selected.artist + " / " + selected.song_title;
    await sendText(token, chatId,
      "Я сопоставил ваш ответ «" + String(text || "").slice(0, 160) + "» с точным вариантом из списка:\n\n" +
      display + "\n\nПоставить этому участнику " + point + " баллов?",
      {
        inline_keyboard: [[
          { text: "Верно", callback_data: "vote_pick_yes" },
          { text: "Не верно", callback_data: "vote_pick_no" },
        ]],
      });
    return;
  }

  await advanceVotingAfterSelection(db, profile, token, chatId, telegramId, state, selected);
}

async function cancelFlow(db: any, profile: any, telegramId: number, token: string, chatId: number) {
  await saveSession(db, telegramId, profile.id, {});
  await sendText(token, chatId, "Текущий сценарий отменён. Ничего не отправлено и не сохранено.", KEYBOARD);
}

async function sendUserStatus(db: any, profile: any, token: string, chatId: number) {
  const season = await latestSeason(db);
  if (!season) { await sendText(token, chatId, "Сейчас в SpringVision нет активного сезона."); return; }
  const [submissionResult, juryResult, televoteResult, temporaryReservationResult] = await Promise.all([
    db.from("submissions").select("status,artist,song_title,country_code,moderation_comment,created_at")
      .eq("season_id", season.id).eq("user_id", profile.id).order("created_at", { ascending: false }).limit(1).maybeSingle(),
    db.from("season_jury").select("user_id").eq("season_id", season.id).eq("user_id", profile.id).is("revoked_at", null).maybeSingle(),
    db.from("televote_ballots").select("id").eq("season_id", season.id).eq("voter_id", profile.id).maybeSingle(),
    db.from("season_country_temporary_reservations").select("country_code,expires_at")
      .eq("season_id", season.id).eq("user_id", profile.id).eq("status", "reserved")
      .gt("expires_at", new Date().toISOString()).maybeSingle(),
  ]);
  if (submissionResult.error || juryResult.error || televoteResult.error || temporaryReservationResult.error) {
    throw new Error("Не удалось загрузить статус аккаунта.");
  }
  const lines = ["Сезон: " + season.title + "."];
  lines.push(season.status === "registration" && isOpenWindow(season.registration_opens_at, season.registration_closes_at)
    ? "Регистрация: открыта." : "Регистрация: закрыта.");
  const submission = submissionResult.data;
  if (submission) {
    lines.push("Ваша заявка: " + submission.country_code + " — " + submission.artist + " / " + submission.song_title + ".");
    lines.push("Статус заявки: " + submission.status + ".");
    if (submission.moderation_comment) lines.push("Комментарий организатора: " + submission.moderation_comment);
  } else {
    lines.push("Вашей заявки в этом сезоне пока нет.");
  }
  if (temporaryReservationResult.data) {
    const country = await db.from("countries").select("name").eq("code", temporaryReservationResult.data.country_code).maybeSingle();
    lines.push("Временная бронь: " + (country.data?.name || temporaryReservationResult.data.country_code.toUpperCase()) +
      " до " + new Date(temporaryReservationResult.data.expires_at).toLocaleString("ru-RU", { timeZone: "Europe/Moscow" }) + " (МСК).");
  }
  const juryActuallyOpen = Boolean(season.jury_voting_open) && (!season.jury_deadline || Date.now() <= Date.parse(season.jury_deadline));
  const televoteActuallyOpen = Boolean(season.televote_open) && (!season.televote_deadline || Date.now() <= Date.parse(season.televote_deadline));
  if (juryResult.data) {
    const voteRows = await db.from("jury_votes").select("id,is_random_fallback")
      .eq("season_id", season.id).eq("juror_id", profile.id).limit(10);
    if (voteRows.error) throw new Error("Не удалось проверить бюллетень жюри.");
    const hasManual = (voteRows.data || []).some((v: any) => !v.is_random_fallback);
    const hasFallback = (voteRows.data || []).some((v: any) => v.is_random_fallback);
    lines.push("Жюри: " + (juryActuallyOpen
      ? (hasFallback ? "обнаружены автоматически назначенные оценки, замену нужно согласовать с организатором." : hasManual ? "бюллетень отправлен (его можно заменить до закрытия)." : "голос ещё не отправлен.")
      : "голосование закрыто."));
  } else {
    lines.push("Жюри: вы не назначены в состав жюри этого сезона.");
  }
  lines.push(televoteActuallyOpen
    ? "Телеголосование: " + (televoteResult.data ? "ваш голос уже принят." : "открыто, вы ещё не голосовали.")
    : "Телеголосование: закрыто.");
  await sendText(token, chatId, lines.join("\n"));
}

async function handleHome(db: any, profile: any, token: string, chatId: number, telegramId: number, text: string, apiKey: string, model: string) {
  const menu = normalize(text);
  let intent = "";
  if (["регистрация", "заявка", "подать заявку", "зарегистрироваться"].some((x) => menu.includes(normalize(x)))) intent = "register";
  else if (["забронировать страну", "бронь", "забронировать"].some((x) => menu.includes(normalize(x)))) intent = "reserve";
  else if (["отменить бронь", "снять бронь"].some((x) => menu.includes(normalize(x)))) intent = "cancel_reservation";
  else if (["жюри", "голос жюри", "оценки"].some((x) => menu.includes(normalize(x)))) intent = "jury";
  else if (["телеголосование", "телеголос", "проголосовать"].some((x) => menu.includes(normalize(x)))) intent = "televote";
  else if (["помощь", "help", "что умеешь"].some((x) => menu.includes(normalize(x)))) intent = "help";
  else if (["продолжить", "continue"].includes(menu)) intent = "continue";
  else if (["статус", "состояние", "status"].includes(menu)) intent = "status";
  else if (["отмена", "cancel"].includes(menu)) intent = "cancel";
  else intent = await classifyIntent(apiKey, model, text);
  if (intent === "register") return beginRegistration(db, profile, telegramId, token, chatId);
  if (intent === "reserve") return beginTemporaryCountryReservation(db, profile, telegramId, token, chatId);
  if (intent === "cancel_reservation") return cancelTemporaryCountryReservation(db, profile, token, chatId);
  if (intent === "jury") return beginVoting(db, profile, telegramId, token, chatId, "jury");
  if (intent === "televote") return beginVoting(db, profile, telegramId, token, chatId, "televote");
  if (intent === "cancel") return cancelFlow(db, profile, telegramId, token, chatId);
  if (intent === "help") return sendText(token, chatId,
    "Я текстовый помощник SpringVision.\n\n" +
    "«Регистрация» — подать заявку, если этап открыт. Подготовьте исполнителя, песню, ссылку на YouTube, рекап до 20 МБ для текстового бота или до 50 МБ для Mini App, и фото исполнителя.\n\n" +
    "«Забронировать страну» — закрепить свободную страну только за вашим аккаунтом на 3 часа. Зарегистрироваться с ней можно здесь или в Mini App. «Отменить бронь» — освободить её раньше.\n\n" +
    "«Жюри» — распределить оценки 12, 10 и 8–1, если вы назначены в жюри.\n" +
    "«Телеголосование» — отправить один бюллетень, если оно открыто.\n\n" +
    "«Статус» — проверить заявку и доступность голосования. «Продолжить» — восстановить незавершённый сценарий. «Назад» — исправить последний шаг. «Отмена» — отменить текущий сценарий.\n\n" +
    "Исполнитель и название песни проверяются ИИ, но никогда не переписываются автоматически. Голоса и заявки отправляются только после подтверждения.");
  if (intent === "status") return sendUserStatus(db, profile, token, chatId);
  if (intent === "continue") return resumeConversation(db, profile, telegramId, token, chatId);
  await sendText(token, chatId, "Я текстовый помощник SpringVision. Сейчас умею проводить регистрацию участника, принимать бюллетень жюри и телеголосование.\n\nКоманды: «статус» — проверить ваши возможности; «назад» — исправить предыдущий ответ; «отмена» — завершить сценарий. Голос сохраняется только после подтверждения.");
}

Deno.serve(async (request: Request) => {
  const token = Deno.env.get("SPRINGVISION_ASSISTANT_BOT_TOKEN");
  const supabaseUrl = Deno.env.get("SUPABASE_URL");
  const serviceRoleKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
  const openRouterKey = Deno.env.get("OPENROUTER_API_KEY");
  const model = "openrouter/free";
  if (request.method === "GET") {
    let webhookConfigured = false;
    let webhookError: string | null = null;
    let webhookDetails: Record<string, any> | null = null;
    if (token && supabaseUrl && serviceRoleKey && openRouterKey) {
      try {
        const baseUrl = supabaseUrl.endsWith("/") ? supabaseUrl.slice(0, -1) : supabaseUrl;
        const webhookUrl = baseUrl + "/functions/v1/springvision-assistant";
        const expectedSecret = await sha256Hex("SpringVision Assistant webhook v1:" + token);
        await telegramCall(token, "setWebhook", {
          url: webhookUrl,
          secret_token: expectedSecret,
          allowed_updates: ["message", "callback_query"],
          max_connections: 1,
          drop_pending_updates: false,
        });
        await telegramCall(token, "setMyCommands", {
          commands: [
            { command: "start", description: "Запустить помощника" },
            { command: "help", description: "Помощь и доступные действия" },
            { command: "status", description: "Проверить статус аккаунта" },
            { command: "continue", description: "Продолжить незавершённый сценарий" },
            { command: "reserve", description: "Забронировать страну на 3 часа" },
            { command: "cancel", description: "Отменить текущий сценарий" },
          ],
        });
        const info = await telegramCall(token, "getWebhookInfo");
        webhookConfigured = String(info.url || "") === webhookUrl;
        webhookDetails = {
          urlConfigured: webhookConfigured,
          pendingUpdates: Number(info.pending_update_count || 0),
          maxConnections: Number(info.max_connections || 0),
          lastErrorDate: info.last_error_date ? new Date(Number(info.last_error_date) * 1000).toISOString() : null,
          lastErrorMessage: typeof info.last_error_message === "string" ? info.last_error_message.slice(0, 240) : null,
        };
        if (!webhookConfigured) webhookError = "Telegram не подтвердил адрес вебхука.";
      } catch (error) {
        webhookError = error instanceof Error ? error.message : "Не удалось настроить Telegram webhook.";
        console.error("Assistant webhook setup failed:", webhookError);
      }
    }
    return json({
      ok: true, service: "SpringVision Text Assistant", status: "active",
      model,
      configured: Boolean(token && supabaseUrl && serviceRoleKey && openRouterKey),
      webhookConfigured, webhookError, webhookDetails,
      missing: [!token ? "SPRINGVISION_ASSISTANT_BOT_TOKEN" : null, !openRouterKey ? "OPENROUTER_API_KEY" : null].filter(Boolean),
    });
  }
  if (request.method !== "POST") return json({ ok: false, error: "Method not allowed." }, 405);
  if (!token || !supabaseUrl || !serviceRoleKey || !openRouterKey) return json({ ok: false, error: "Assistant bot environment is not configured." }, 503);
  const expectedSecret = await sha256Hex("SpringVision Assistant webhook v1:" + token);
  const receivedSecret = request.headers.get("x-telegram-bot-api-secret-token") || "";
  if (receivedSecret !== expectedSecret) return json({ ok: false, error: "Forbidden." }, 403);
  let update: Record<string, any>;
  try { update = await request.json(); } catch { return json({ ok: false, error: "Invalid JSON." }, 400); }
  const updateId = Number(update.update_id);
  if (!Number.isSafeInteger(updateId) || updateId < 0) return json({ ok: false, error: "Invalid update_id." }, 400);
  const message = update.message;
  const callback = update.callback_query;
  const from = message?.from || callback?.from;
  const chatId = Number(message?.chat?.id || callback?.message?.chat?.id || 0);
  const telegramId = Number(from?.id || 0);
  const chatType = message?.chat?.type || callback?.message?.chat?.type || "";
  if (!chatId || !telegramId || (chatType && chatType !== "private")) return json({ ok: true, ignored: true });
  const db = createClient(supabaseUrl, serviceRoleKey, { auth: { persistSession: false, autoRefreshToken: false } });
  const claimed = await db.from("springvision_assistant_updates").insert({
    update_id: updateId,
    status: "processing",
    processing_started_at: new Date().toISOString(),
  }).select("update_id").maybeSingle();

  if (claimed.error?.code === "23505") {
    // At-most-once processing: never replay an update whose handler may already
    // have advanced a conversation state before a delivery failure or runtime restart.
    const previous = await db.from("springvision_assistant_updates")
      .select("status").eq("update_id", updateId).maybeSingle();
    if (previous.error) return json({ ok: false, error: "Temporary database error." }, 503);
    return json({
      ok: true,
      duplicate: true,
      state: previous.data?.status || "unknown",
    });
  } else if (claimed.error) {
    console.error("Assistant update claim failed:", claimed.error.message);
    return json({ ok: false, error: "Temporary database error." }, 503);
  }

  const finish = async (payload: Record<string, any> = { ok: true }) => {
    const completed = await db.from("springvision_assistant_updates").update({
      status: "processed",
      processed_at: new Date().toISOString(),
      last_error: null,
    }).eq("update_id", updateId);
    if (completed.error) {
      console.error("Assistant update completion failed:", completed.error.message);
      return json({ ok: false, error: "Could not finalize update." }, 503);
    }
    return json(payload);
  };

  try {
    if (callback?.id) {
      await telegramCall(token, "answerCallbackQuery", {
        callback_query_id: callback.id,
        text: callback.data === "vote_pick_yes" ? "Подтверждаю выбор…" :
          callback.data === "vote_pick_no" ? "Отклоняю выбор…" : undefined,
      });
    }
    const text = String(message?.text || (callback?.data === "check_link" ? "Проверить привязку" : "")).trim();
    if (!message && !callback) return await finish({ ok: true, ignored: true });
    const incomingCommand = String(text.split(/\s+/)[0] || "").split("@")[0].toLowerCase();
    if (incomingCommand === "/start" || text === "Начать") {
      const existingLink = await findLink(db, telegramId);
      if (existingLink) {
        const existingProfile = await loadProfile(db, telegramId);
        if (existingProfile) {
          await sendText(token, chatId, "Вы уже привязаны к SpringVision. Проверяю сохранённый прогресс…", KEYBOARD);
          await resumeConversation(db, existingProfile, telegramId, token, chatId);
        } else {
          await startLink(db, token, chatId);
        }
      } else {
        await startLink(db, token, chatId);
      }
      return await finish({ ok: true });
    }
    if (text === "Проверить привязку" || callback?.data === "check_link") {
      const link = await findLink(db, telegramId);
      if (!link) {
        await sendText(token, chatId, "Пока не вижу подтверждения. Откройте основной бот по ссылке из предыдущего сообщения, нажмите START и затем проверьте ещё раз.");
        return await finish({ ok: true });
      }
      const profile = await loadProfile(db, telegramId);
      if (!profile) {
        await sendText(token, chatId, "Привязка подтверждена, но профиль SpringVision не найден. Откройте основное мини-приложение один раз и вернитесь сюда.");
        return await finish({ ok: true });
      }
      await sendText(token, chatId, "✅ Аккаунт привязан.\nЗдравствуйте, " + (profile.display_name || "участник") + "! Проверяю сохранённый прогресс…", KEYBOARD);
      await resumeConversation(db, profile, telegramId, token, chatId);
      return await finish({ ok: true });
    }
    const link = await findLink(db, telegramId);
    if (!link) { await startLink(db, token, chatId); return await finish({ ok: true }); }
    const profile = await loadProfile(db, telegramId);
    if (!profile) {
      await sendText(token, chatId, "Аккаунт пока не найден в SpringVision. Откройте основное мини-приложение один раз, затем вернитесь сюда.");
      return await finish({ ok: true });
    }
    if (["отмена", "cancel"].includes(normalize(text))) {
      await cancelFlow(db, profile, telegramId, token, chatId);
      return await finish({ ok: true });
    }
    if (["статус", "состояние", "status"].includes(normalize(text))) {
      await sendUserStatus(db, profile, token, chatId);
      return await finish({ ok: true });
    }
    if (["продолжить", "continue"].includes(normalize(text))) {
      const currentState = await getSession(db, telegramId, profile.id);
      if (currentState.flow === "registration" && currentState.step === "verify") {
        await handleRegistration(db, profile, token, chatId, telegramId, currentState, message || {}, text, openRouterKey, model);
      } else {
        await resumeConversation(db, profile, telegramId, token, chatId);
      }
      return await finish({ ok: true });
    }

    const countryPick = /^vote_country:(\d+):(\d+)$/.exec(String(callback?.data || ""));
    if (countryPick) {
      await handleVotingCountryCallback(db, profile, token, chatId, telegramId, Number(countryPick[1]), Number(countryPick[2]), callback.message || null);
      return await finish({ ok: true });
    }
    const pagePick = /^vote_page:(\d+):(\d+)$/.exec(String(callback?.data || ""));
    if (pagePick) {
      await handleVotingPageCallback(db, profile, token, chatId, telegramId, Number(pagePick[1]), Number(pagePick[2]), callback.message || null);
      return await finish({ ok: true });
    }

    if (callback?.data === "vote_pick_yes" || callback?.data === "vote_pick_no") {
      await handleVotingSelectionCallback(
        db, profile, token, chatId, telegramId,
        callback.data === "vote_pick_yes",
        callback.message || null
      );
      return await finish({ ok: true });
    }

    if (["помощь", "help", "/help"].includes(normalize(text))) {
      await sendText(token, chatId,
        "Помощь SpringVision\n\n" +
        "Регистрация: страна → исполнитель → песня → ссылка YouTube → проверка ИИ → рекап до 20 МБ в текстовом боте (до 50 МБ в Mini App) → фото → подтверждение.\n" +
        "Исполнитель и песня остаются в исходном написании: ИИ только проверяет их и показывает замечания.\n\n" +
        "«Забронировать страну» — закрепить свободную страну за вами на 3 часа. Зарегистрироваться можно здесь или в Mini App. «Отменить бронь» — освободить её раньше.\n\n" +
        "Жюри: 12, 10 и 8–1 баллов, по одной оценке каждой стране.\n" +
        "Телеголосование: один бюллетень на аккаунт.\n\n" +
        "«Продолжить» — восстановить сценарий, «Назад» — исправить шаг, «Отмена» — прекратить текущий сценарий.\n" +
        "Ни заявка, ни голос не отправляются без итогового подтверждения.");
      return await finish({ ok: true });
    }

    const state = await getSession(db, telegramId, profile.id);
    const menuAction = normalize(text);
    const reserveAction = ["забронировать страну", "забронировать", "бронь", "reserve", "/reserve"].includes(menuAction);
    const cancelBookingAction = ["отменить бронь", "снять бронь", "cancel reservation", "/unreserve"].includes(menuAction);
    if (reserveAction) {
      if (state.flow && state.flow !== "country_reservation") {
        await sendText(token, chatId, "Сначала завершите текущий сценарий или нажмите «Отмена». Бронь страны запускается отдельно.", KEYBOARD);
      } else {
        await beginTemporaryCountryReservation(db, profile, telegramId, token, chatId);
      }
      return await finish({ ok: true });
    }
    if (cancelBookingAction) {
      if (state.flow === "registration" || state.flow === "jury" || state.flow === "televote") {
        await sendText(token, chatId, "Сначала завершите или отмените текущий сценарий, затем снимите бронь.", KEYBOARD);
      } else {
        if (state.flow === "country_reservation") await saveSession(db, telegramId, profile.id, {});
        await cancelTemporaryCountryReservation(db, profile, token, chatId);
      }
      return await finish({ ok: true });
    }
    if (state.flow === "country_reservation") {
      if (["отмена", "назад", "cancel"].includes(menuAction)) {
        await saveSession(db, telegramId, profile.id, {});
        await sendText(token, chatId, "Выбор страны для брони отменён. Никакая страна не была забронирована.", KEYBOARD);
      } else {
        await finishTemporaryCountryReservation(db, profile, telegramId, token, chatId, state, text, openRouterKey, model);
      }
      return await finish({ ok: true });
    }
    const actionFlow =
      ["регистрация", "заявка"].includes(menuAction) ? "registration" :
      ["жюри", "голос жюри"].includes(menuAction) ? "jury" :
      ["телеголосование", "телеголос"].includes(menuAction) ? "televote" : null;
    if (state.flow && actionFlow) {
      if (state.flow === actionFlow) {
        await resumeConversation(db, profile, telegramId, token, chatId);
      } else {
        await sendText(token, chatId,
          "У вас уже есть незавершённый сценарий: " +
          (state.flow === "registration" ? "регистрация" : state.flow === "jury" ? "голосование жюри" : "телеголосование") +
          ". Чтобы не потерять введённые данные, сначала нажмите «Продолжить» или «Отмена». Новый сценарий пока не запущен.");
      }
      return await finish({ ok: true });
    }
    if (state.flow === "registration") {
      await handleRegistration(db, profile, token, chatId, telegramId, state, message || {}, text, openRouterKey, model);
    } else if (state.flow === "jury" || state.flow === "televote") {
      await handleVoting(db, profile, token, chatId, telegramId, state, text, openRouterKey, model);
    } else {
      await handleHome(db, profile, token, chatId, telegramId, text, openRouterKey, model);
    }
    if (updateId % 100 === 0) {
      await db.from("springvision_assistant_updates").delete().lt("received_at", new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString());
      await db.from("springvision_assistant_link_challenges").delete().is("linked_at", null).lt("expires_at", new Date(Date.now() - 7 * 24 * 60 * 60 * 1000).toISOString());
      await db.from("springvision_assistant_sessions").delete().lt("expires_at", new Date().toISOString());
    }
    return await finish({ ok: true });
  } catch (error) {
    console.error("SpringVision assistant error:", error);
    try {
      await sendText(token, chatId, error instanceof Error ? error.message : "Произошла ошибка. Попробуйте ещё раз.");
      return await finish({ ok: true, handled: "error" });
    } catch (deliveryError) {
      const failure = await db.from("springvision_assistant_updates").update({
        status: "failed",
        processing_started_at: new Date().toISOString(),
        last_error: String(error instanceof Error ? error.message : "handler error").slice(0, 240),
      }).eq("update_id", updateId);
      if (failure.error) console.error("Could not mark failed webhook update:", failure.error.message);
      console.error("Could not deliver assistant error response:", deliveryError);
      // A retry could reinterpret the same text as the next form field because
      // earlier state writes may already have committed. Acknowledge this update.
      return json({ ok: true, handled: "delivery_unavailable" });
    }
  }
});
