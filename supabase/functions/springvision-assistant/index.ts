import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

const BUCKET = "springvision-private";
const POINTS = [12, 10, 8, 7, 6, 5, 4, 3, 2, 1];
const PRIMARY_BOT_USERNAME = "SpringVisionnbot";
const KEYBOARD = {
  keyboard: [
    [{ text: "Продолжить" }, { text: "Регистрация" }],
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
    "Ты маршрутизатор текстового бота SpringVision. По сообщению выбери ровно один intent из register, jury, televote, help, cancel, unknown. Не выполняй действий, не придумывай факты. Верни JSON: {\"intent\":\"...\"}.",
    JSON.stringify({ message: text }),
  );
  const allowed = ["register", "jury", "televote", "help", "cancel", "unknown"];
  return allowed.includes(String(result.intent)) ? String(result.intent) : "unknown";
}

async function normalizeAnswer(apiKey: string, model: string, field: string, raw: string) {
  const source = String(raw || "").trim().slice(0, 2000);
  const simple = normalize(source);
  if (/^(отмена|отменить|передумал|передумала|не надо|стоп|cancel)$/.test(simple)) return { intent: "cancel", value: source };
  if (/^(помощь|help|не понимаю|что писать|как это сделать)$/.test(simple)) return { intent: "help", value: source };
  if (!source) return { intent: "answer", value: "" };
  try {
    const result = await askOpenRouter(apiKey, model,
      "Ты помощник заполнения формы SpringVision. Верни JSON {\"value\":\"...\",\"intent\":\"answer|cancel|help\"}. intent=cancel только когда пользователь явно отказывается. intent=help только когда задаёт вопрос о текущем поле. Для intent=answer value должно быть точной дословной подстрокой исходного сообщения. Не исправляй имена, названия песен, ссылки, написание и регистр. Не выдумывай и не добавляй слова.",
      JSON.stringify({ field, raw: source }));
    const intent = ["answer", "cancel", "help"].includes(String(result.intent)) ? String(result.intent) : "answer";
    if (intent !== "answer") return { intent, value: source };
    const candidate = typeof result.value === "string" ? result.value.trim() : "";
    const exact = candidate && (source.toLowerCase().includes(candidate.toLowerCase()) || normalize(source).includes(normalize(candidate)));
    return { intent: "answer", value: exact ? candidate : source };
  } catch (error) {
    console.warn("OpenRouter field parsing fallback:", field, error);
    return { intent: "answer", value: source };
  }
}

async function telegramCall(token: string, method: string, body: Record<string, unknown> = {}) {
  const response = await fetch("https://api.telegram.org/bot" + token + "/" + method, {
    method: "POST",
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
  if (result.error || !result.data) return null;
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
    .select("state,expires_at").eq("telegram_id", telegramId).maybeSingle();
  if (result.error) throw new Error("Не удалось загрузить диалог.");
  if (!result.data || Date.parse(result.data.expires_at) <= Date.now()) {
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
  if (state.flow === "registration") {
    const data = state.data || {};
    const prompts: Record<string, string> = {
      country: "Продолжим регистрацию. Выберите страну по номеру или названию из списка ниже.",
      artist: "Продолжим регистрацию. Как называется исполнитель?",
      song: "Продолжим регистрацию. Как называется песня?",
      performanceUrl: "Продолжим регистрацию. Пришлите ссылку на выступление или клип.",
      recap: "Продолжим регистрацию. Отправьте 30-секундный рекап как видео MP4, WebM или MOV (до 20 МБ).",
      photo: "Продолжим регистрацию. Отправьте фотографию исполнителя (JPG, PNG или WebP, до 10 МБ).",
      confirm: "Вы остановились на подтверждении заявки. Проверьте данные ниже и подтвердите отправку или отмените её.",
    };
    let message = prompts[String(state.step || "")] || "Регистрация сохранена. Продолжим с последнего шага.";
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
    const point = POINTS[votes.length];
    await sendText(token, chatId, "Продолжим голосование " + kind + " в сезоне «" + state.data.seasonTitle +
      "». Следующая оценка: " + point + " баллов. Напишите номер, страну, исполнителя или название песни. «Назад» отменяет последнюю оценку.");
    await sendNumberedList(token, chatId, "Участники голосования", state.targets || [],
      (row: any, index: number) => (index + 1) + ". " + submissionCountry(row) + " — " + row.artist + " / " + row.song_title, 3200);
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
  const expired = await db.from("season_country_reservations").update({ status: "expired", updated_at: nowIso })
    .eq("status", "reserved").not("expires_at", "is", null).lte("expires_at", nowIso);
  if (expired.error) throw new Error("Не удалось обновить срок резервации страны.");
  const [countriesResult, submissionsResult, reservationsResult, ownReservationResult] = await Promise.all([
    db.from("countries").select("code,name").eq("enabled", true).order("name", { ascending: true }),
    db.from("submissions").select("country_code").eq("season_id", seasonId).in("status", ["pending", "approved"]),
    db.from("season_country_reservations").select("country_code,user_id,target_season_id,expires_at").eq("status", "reserved"),
    db.from("season_country_reservations").select("country_code,target_season_id,expires_at").eq("user_id", profileId).eq("status", "reserved").maybeSingle(),
  ]);
  if (countriesResult.error || submissionsResult.error || reservationsResult.error || ownReservationResult.error) {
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
    return { countries: (countriesResult.data || []).filter((c: any) => c.code === ownReservation.country_code), ownReservation };
  }
  if (ownReservation) throw new Error("У вас есть действующая резервация страны для другого сезона. Сначала используйте её или дождитесь освобождения.");
  const heldByOthers = new Set(reservations.filter((r: any) => r.user_id !== profileId).map((r: any) => String(r.country_code)));
  const available = (countriesResult.data || []).filter((c: any) => !occupied.has(String(c.code)) && !heldByOthers.has(String(c.code)));
  return { countries: available, ownReservation: null };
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
    step: result.ownReservation ? "artist" : "country",
    data: { seasonId: season.id, seasonTitle: season.title, countryCode: result.ownReservation?.country_code || null },
    countryOptions: result.countries,
    countryReserved: Boolean(result.ownReservation),
  };
  await saveSession(db, telegramId, profile.id, state);
  if (result.ownReservation) {
    await sendText(token, chatId, "Вы регистрируетесь в сезоне «" + season.title + "».\nВаша резервация закрепляет страну: " + result.countries[0].name + " (" + result.countries[0].code + ").\n\nКак называется исполнитель?");
  } else {
    await sendText(token, chatId, "Регистрация в сезоне «" + season.title + "». Ниже перечислены доступные страны. Номер можно отправить отдельно.");
    await sendNumberedList(token, chatId, "Свободные страны", result.countries,
      (country: any, index: number) => (index + 1) + ". " + country.name + " (" + country.code + ")", 3200);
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
    data: { seasonId: season.id, seasonTitle: season.title, votes: [], replaceExisting },
    targets: result.targets,
  };
  await saveSession(db, telegramId, profile.id, state);
  await sendText(token, chatId,
    (kind === "jury" ? "Голосование жюри" : "Телеголосование") + " · «" + season.title + "»\n\nРаспределите баллы по системе SpringVision: 12, 10, 8–1. Каждый балл выдаётся один раз, одной стране нельзя поставить две оценки." +
    (replaceExisting ? "\n\n⚠️ У вас уже есть бюллетень. После подтверждения новые оценки заменят предыдущие." : "") +
    "\n\nСначала выберите страну для " + POINTS[0] + " баллов. Можно отправить номер или название из списка ниже.");
  await sendNumberedList(token, chatId, "Участники голосования", result.targets,
    (row: any, index: number) => (index + 1) + ". " + submissionCountry(row) + " — " + row.artist + " / " + row.song_title, 3200);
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
  if (fileSize && fileSize > maxBytes) throw new Error(role === "photo" ? "Фото должно быть не больше 10 МБ." : "Telegram Bot API скачивает файлы до 20 МБ. Сожмите рекап и отправьте снова.");
  const info = await telegramCall(token, "getFile", { file_id: fileId });
  const reportedSize = Number(info.file_size || fileSize || 0);
  if (reportedSize > maxBytes) throw new Error(role === "photo" ? "Фото должно быть не больше 10 МБ." : "Рекап превышает лимит Telegram в 20 МБ.");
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
  const nowIso = new Date().toISOString();
  const expired = await db.from("season_country_reservations").update({ status: "expired", updated_at: nowIso })
    .eq("status", "reserved").not("expires_at", "is", null).lte("expires_at", nowIso);
  if (expired.error) throw new Error("Не удалось обновить срок резервации страны.");
  const seasonResult = await db.from("seasons").select("id,title,status,registration_opens_at,registration_closes_at")
    .eq("id", data.seasonId).maybeSingle();
  if (seasonResult.error || !seasonResult.data) throw new Error("Сезон больше не найден. Начните регистрацию заново.");
  const season = seasonResult.data;
  if (season.status !== "registration" || !isOpenWindow(season.registration_opens_at, season.registration_closes_at)) {
    throw new Error("Регистрация закрылась до подтверждения заявки.");
  }
  const [countryResult, existingResult, reservationResult, countryHoldResult, songsResult] = await Promise.all([
    db.from("countries").select("code,name").eq("code", data.countryCode).eq("enabled", true).maybeSingle(),
    db.from("submissions").select("id").eq("season_id", season.id).eq("user_id", profile.id).in("status", ["pending", "approved"]).maybeSingle(),
    db.from("season_country_reservations").select("id,country_code,target_season_id,expires_at").eq("user_id", profile.id).eq("status", "reserved").maybeSingle(),
    db.from("season_country_reservations").select("user_id,target_season_id,expires_at").eq("country_code", data.countryCode).eq("status", "reserved").maybeSingle(),
    db.from("submissions").select("song_title").eq("season_id", season.id).in("status", ["pending", "approved"]),
  ]);
  if (countryResult.error || existingResult.error || reservationResult.error || countryHoldResult.error || songsResult.error) {
    throw new Error("Не удалось проверить заявку перед отправкой.");
  }
  if (!countryResult.data) throw new Error("Выбранная страна недоступна.");
  if (existingResult.data) throw new Error("У вас уже есть активная заявка в этом сезоне.");
  const reservation = reservationResult.data || null;
  if (reservation && (reservation.target_season_id !== season.id || reservation.country_code !== data.countryCode)) {
    throw new Error("Выбранная страна не совпадает с вашей активной резервацией.");
  }
  if (reservation?.expires_at && Date.now() >= Date.parse(reservation.expires_at)) throw new Error("Срок резервации истёк.");
  if (countryHoldResult.data && (!countryHoldResult.data.expires_at || Date.parse(countryHoldResult.data.expires_at) > Date.now()) && (countryHoldResult.data.user_id !== profile.id || countryHoldResult.data.target_season_id !== season.id)) {
    throw new Error("Эта страна уже зарезервирована другим участником.");
  }
  const duplicateSong = (songsResult.data || []).some((row: any) => normalizeSongKey(row.song_title) === normalizeSongKey(data.songTitle));
  if (duplicateSong) throw new Error("Эта песня уже выбрана другой страной. Укажите другую композицию.");

  let recapPath: string | null = null;
  let photoPath: string | null = null;
  try {
    recapPath = await saveTelegramMedia(db, token, data.recap.fileId, data.recap.fileSize, "recap", data.recap.mime, data.recap.fileName || null, season.id);
    photoPath = await saveTelegramMedia(db, token, data.performerPhoto.fileId, data.performerPhoto.fileSize, "photo", data.performerPhoto.mime, data.performerPhoto.fileName || null, season.id);
    const inserted = await db.from("submissions").insert({
      season_id: season.id, user_id: profile.id, country_code: data.countryCode,
      artist: data.artist, song_title: data.songTitle, performance_url: data.performanceUrl,
      recap_storage_path: recapPath, performer_photo_storage_path: photoPath, status: "pending",
    }).select("id,status").single();
    if (inserted.error) {
      if (inserted.error.code === "23505") throw new Error("Страна, песня или аккаунт уже заняты активной заявкой.");
      throw new Error("Не удалось отправить заявку: " + inserted.error.message);
    }
    if (reservation) {
      await db.from("season_country_reservations").update({
        status: "submitted", submission_id: inserted.data.id, updated_at: new Date().toISOString(),
      }).eq("id", reservation.id).eq("status", "reserved");
    }
    await db.from("audit_log").insert({
      actor_id: profile.id, action: "submission_created", entity_type: "submission", entity_id: inserted.data.id,
      details: { season_id: season.id, country_code: data.countryCode, source: "telegram_text_assistant" },
    });
    return inserted.data;
  } catch (error) {
    const paths = [recapPath, photoPath].filter(Boolean) as string[];
    if (paths.length) await db.storage.from(BUCKET).remove(paths);
    throw error;
  }
}

async function saveVotingBallot(db: any, profile: any, kind: "jury" | "televote", state: any) {
  const seasonId = String(state.data?.seasonId || "");
  const votes = Array.isArray(state.data?.votes) ? state.data.votes : [];
  if (votes.length !== 10 || votes.map((v: any) => Number(v.points)).sort((a: number, b: number) => b - a).join(",") !== POINTS.join(",")) {
    throw new Error("Бюллетень должен содержать все оценки 12, 10 и от 8 до 1 ровно по одному разу.");
  }
  if (new Set(votes.map((v: any) => String(v.submissionId))).size !== 10) throw new Error("Одной стране нельзя присвоить два набора баллов.");
  const seasonResult = await db.from("seasons").select("id,title,status,jury_voting_open,jury_deadline,televote_open,televote_deadline")
    .eq("id", seasonId).maybeSingle();
  if (seasonResult.error || !seasonResult.data) throw new Error("Сезон не найден.");
  const season = seasonResult.data;
  if (kind === "jury") {
    if (season.status !== "jury_voting" || !season.jury_voting_open || (season.jury_deadline && Date.now() > Date.parse(season.jury_deadline))) {
      throw new Error("Голосование жюри уже закрыто.");
    }
    const [membership, ownSubmission, targetResult] = await Promise.all([
      db.from("season_jury").select("submission_id").eq("season_id", seasonId).eq("user_id", profile.id).is("revoked_at", null).maybeSingle(),
      db.from("submissions").select("id").eq("season_id", seasonId).eq("user_id", profile.id).eq("status", "approved").maybeSingle(),
      db.from("submissions").select("id,user_id,status").eq("season_id", seasonId).eq("status", "approved").in("id", votes.map((v: any) => v.submissionId)),
    ]);
    if (membership.error || ownSubmission.error || targetResult.error || !membership.data) throw new Error("Ваше право голоса жюри не подтверждено.");
    if ((targetResult.data || []).length !== 10) throw new Error("В бюллетене есть недоступная страна.");
    const ownId = membership.data.submission_id || ownSubmission.data?.id || null;
    if ((targetResult.data || []).some((row: any) => String(row.id) === String(ownId) || String(row.user_id) === String(profile.id))) {
      throw new Error("Жюри не может голосовать за собственную страну.");
    }
    const previousVotes = await db.from("jury_votes").select("is_random_fallback")
      .eq("season_id", seasonId).eq("juror_id", profile.id).limit(10);
    if (previousVotes.error) throw new Error("Не удалось проверить предыдущий бюллетень жюри.");
    if ((previousVotes.data || []).some((row: any) => row.is_random_fallback)) {
      throw new Error("Для вашего места жюри уже назначены автоматические оценки. Заменить их нельзя.");
    }
    const saved = await db.rpc("replace_springvision_jury_ballot", {
      p_season_id: seasonId, p_juror_id: profile.id,
      p_votes: votes.map((v: any) => ({ submissionId: v.submissionId, points: Number(v.points) })),
    });
    if (saved.error) throw new Error("Не удалось сохранить бюллетень жюри: " + saved.error.message);
    await db.from("audit_log").insert({
      actor_id: profile.id, action: "jury_vote_submitted", entity_type: "season", entity_id: seasonId,
      details: { source: "telegram_text_assistant" },
    });
    return;
  }
  if (season.status !== "televoting" || !season.televote_open || (season.televote_deadline && Date.now() > Date.parse(season.televote_deadline))) {
    throw new Error("Телеголосование уже закрыто.");
  }
  const [already, targets] = await Promise.all([
    db.from("televote_ballots").select("id").eq("season_id", seasonId).eq("voter_id", profile.id).maybeSingle(),
    db.from("submissions").select("id").eq("season_id", seasonId).eq("status", "approved").in("id", votes.map((v: any) => v.submissionId)),
  ]);
  if (already.error || targets.error) throw new Error("Не удалось проверить телеголосование.");
  if (already.data) throw new Error("Вы уже отправили голос в этом телеголосовании.");
  if ((targets.data || []).length !== 10) throw new Error("В бюллетене есть недоступная страна.");
  const ballot = await db.from("televote_ballots").insert({ season_id: seasonId, voter_id: profile.id }).select("id").single();
  if (ballot.error) throw new Error(ballot.error.code === "23505" ? "Вы уже отправили голос в этом телеголосовании." : "Не удалось создать бюллетень: " + ballot.error.message);
  const savedPoints = await db.from("televote_points").insert(votes.map((v: any) => ({
    ballot_id: ballot.data.id, target_submission_id: v.submissionId, points: Number(v.points),
  })));
  if (savedPoints.error) {
    await db.from("televote_ballots").delete().eq("id", ballot.data.id);
    throw new Error("Не удалось сохранить баллы телеголосования: " + savedPoints.error.message);
  }
  await db.from("audit_log").insert({
    actor_id: profile.id, action: "televote_submitted", entity_type: "season", entity_id: seasonId,
    details: { source: "telegram_text_assistant" },
  });
}

async function handleRegistration(db: any, profile: any, token: string, chatId: number, telegramId: number, state: any, message: any, text: string, apiKey: string, model: string) {
  const data = state.data || {};
  const command = normalize(text);
  if (["назад", "предыдущий шаг", "вернуться"].includes(command)) {
    const previous: Record<string, string> = { song: "artist", performanceurl: "song", recap: "performanceUrl", photo: "recap", confirm: "photo" };
    if (state.step === "artist" && !state.countryReserved) previous.artist = "country";
    const next = previous[String(state.step || "").toLowerCase()];
    if (!next) {
      await sendText(token, chatId, state.step === "artist" ? "Страна закреплена вашей резервацией, изменить её нельзя." : "Это первый шаг. Назад возвращаться некуда.");
      return;
    }
    const invalidated: Record<string, string[]> = {
      country: ["countryCode", "artist", "songTitle", "performanceUrl", "recap", "performerPhoto"],
      artist: ["artist", "songTitle", "performanceUrl", "recap", "performerPhoto"],
      song: ["songTitle", "performanceUrl", "recap", "performerPhoto"],
      performanceUrl: ["performanceUrl", "recap", "performerPhoto"],
      recap: ["recap", "performerPhoto"],
      photo: ["performerPhoto"],
    };
    for (const key of invalidated[next] || []) delete data[key];
    state.data = data;
    state.step = next;
    await saveSession(db, telegramId, profile.id, state);
    const prompts: Record<string, string> = { country: "Выберите свободную страну по номеру или названию.", artist: "Введите имя исполнителя.", song: "Введите название песни.", performanceUrl: "Пришлите ссылку на выступление или клип.", recap: "Повторно отправьте рекап как видео.", photo: "Повторно отправьте фотографию исполнителя." };
    await sendText(token, chatId, "Возвращаемся на предыдущий шаг. " + prompts[next]);
    if (next === "country") await sendNumberedList(token, chatId, "Свободные страны", state.countryOptions || [], (country: any, index: number) => (index + 1) + ". " + country.name + " (" + country.code + ")", 3200);
    return;
  }
  if (state.step === "country") {
    const ai = await normalizeAnswer(apiKey, model, "country", text);
    if (ai.intent === "cancel") return cancelFlow(db, profile, telegramId, token, chatId);
    if (ai.intent === "help") {
      await sendText(token, chatId, "Выберите свободную страну по номеру или напишите её официальное название. Можно использовать код страны из скобок.");
      return;
    }
    const country = await chooseCountryFromMessage(ai.value, state.countryOptions || [], apiKey, model);
    if (!country) {
      await sendText(token, chatId, "Не нашёл эту страну среди свободных. Отправьте номер из списка или точное название.");
      return;
    }
    data.countryCode = country.code; state.data = data; state.step = "artist";
    await saveSession(db, telegramId, profile.id, state);
    await sendText(token, chatId, "Страна: " + country.name + ".\n\nКак называется исполнитель?");
    return;
  }
  if (state.step === "artist") {
    const ai = await normalizeAnswer(apiKey, model, "artist", text);
    if (ai.intent === "cancel") return cancelFlow(db, profile, telegramId, token, chatId);
    if (ai.intent === "help") { await sendText(token, chatId, "Напишите сценическое имя или имя исполнителя. До 120 символов."); return; }
    if (!ai.value || ai.value.length > 120) { await sendText(token, chatId, "Укажите имя исполнителя одним сообщением (до 120 символов)."); return; }
    data.artist = ai.value; state.data = data; state.step = "song";
    await saveSession(db, telegramId, profile.id, state); await sendText(token, chatId, "Название песни?"); return;
  }
  if (state.step === "song") {
    const ai = await normalizeAnswer(apiKey, model, "song title", text);
    if (ai.intent === "cancel") return cancelFlow(db, profile, telegramId, token, chatId);
    if (ai.intent === "help") { await sendText(token, chatId, "Укажите точное название песни, до 160 символов."); return; }
    if (!ai.value || ai.value.length > 160) { await sendText(token, chatId, "Укажите название песни (до 160 символов)."); return; }
    data.songTitle = ai.value; state.data = data; state.step = "performanceUrl";
    await saveSession(db, telegramId, profile.id, state);
    await sendText(token, chatId, "Пришлите ссылку на полное выступление или видео песни на YouTube."); return;
  }
  if (state.step === "performanceUrl") {
    const ai = await normalizeAnswer(apiKey, model, "YouTube performance URL", text);
    if (ai.intent === "cancel") return cancelFlow(db, profile, telegramId, token, chatId);
    if (ai.intent === "help") { await sendText(token, chatId, "Нужна полная ссылка на видео выступления или клипа, например https://www.youtube.com/watch?v=…"); return; }
    if (ai.value.length > 2048) { await sendText(token, chatId, "Ссылка слишком длинная. Отправьте URL до 2048 символов."); return; }
    let url: URL | null = null;
    try { url = new URL(ai.value); } catch { url = null; }
    if (!url || !["http:", "https:"].includes(url.protocol)) {
      await sendText(token, chatId, "Это не похоже на ссылку. Отправьте полный URL, начинающийся с https://."); return;
    }
    data.performanceUrl = url.toString(); state.data = data; state.step = "recap";
    await saveSession(db, telegramId, profile.id, state);
    await sendText(token, chatId, "Теперь отправьте 30-секундный рекап именно как видео, чтобы Telegram передал длительность ролика. MP4, WebM или MOV, до 20 МБ."); return;
  }
  if (state.step === "recap") {
    const file = attachmentFromMessage(message, "recap");
    if (!file) { await sendText(token, chatId, "Жду видео рекапа. Отправьте MP4, WebM или MOV именно как видео, а не как документ."); return; }
    if (!file.duration) { await sendText(token, chatId, "Не удалось определить длительность. Отправьте ролик именно как видео, не как документ."); return; }
    if (file.duration > 30) { await sendText(token, chatId, "Рекап длится " + file.duration + " секунд. Нужен ролик не длиннее 30 секунд. Обрежьте его и отправьте снова."); return; }
    if (file.fileSize && file.fileSize > 20 * 1024 * 1024) { await sendText(token, chatId, "Рекап больше 20 МБ. Сожмите видео до 20 МБ или меньше."); return; }
    data.recap = file; state.data = data; state.step = "photo";
    await saveSession(db, telegramId, profile.id, state);
    await sendText(token, chatId, "Рекап принят. Теперь отправьте фотографию исполнителя (JPG, PNG или WebP)."); return;
  }
  if (state.step === "photo") {
    const file = attachmentFromMessage(message, "photo");
    if (!file) { await sendText(token, chatId, "Жду фотографию исполнителя. Отправьте обычное фото или файл JPG/PNG/WebP."); return; }
    if (file.fileSize && file.fileSize > 10 * 1024 * 1024) { await sendText(token, chatId, "Фото больше 10 МБ. Уменьшите его и отправьте снова."); return; }
    data.performerPhoto = file; state.data = data; state.step = "confirm";
    await saveSession(db, telegramId, profile.id, state);
    const country = (state.countryOptions || []).find((c: any) => c.code === data.countryCode);
    await sendText(token, chatId,
      "Проверьте заявку:\n\nСезон: " + data.seasonTitle + "\nСтрана: " + (country?.name || data.countryCode) +
      "\nИсполнитель: " + data.artist + "\nПесня: " + data.songTitle + "\nВидео: " + data.performanceUrl +
      "\nРекап: прикреплён\nФото: прикреплено\n\nОтправить заявку на модерацию? Ответьте «Подтвердить» или «Отмена».");
    return;
  }
  if (state.step === "confirm") {
    const answer = normalize(text);
    if (["отмена", "нет", "не отправлять", "cancel"].includes(answer)) return cancelFlow(db, profile, telegramId, token, chatId);
    if (!["да", "подтвердить", "отправить", "подтверждаю", "yes"].includes(answer)) {
      await sendText(token, chatId, "Ответьте «Подтвердить», чтобы отправить заявку, или «Отмена», чтобы её удалить."); return;
    }
    await sendText(token, chatId, "Проверяю данные и загружаю вложения…");
    const result = await submitRegistration(db, profile, token, state);
    await saveSession(db, telegramId, profile.id, {});
    await sendText(token, chatId, "✅ Заявка отправлена на модерацию.\nНомер записи: " + result.id + "\nСтатус: " + result.status + ".\n\nОрганизаторы рассмотрят её в панели SpringVision.");
  }
}

async function handleVoting(db: any, profile: any, token: string, chatId: number, telegramId: number, state: any, text: string, apiKey: string, model: string) {
  if (["назад", "предыдущий шаг", "вернуться"].includes(normalize(text))) {
    const votes = Array.isArray(state.data.votes) ? state.data.votes : [];
    if (!votes.length) { await sendText(token, chatId, "Это первый голос в бюллетене. Назад возвращаться некуда."); return; }
    const removed = votes.pop();
    state.data.votes = votes;
    state.step = "target";
    await saveSession(db, telegramId, profile.id, state);
    await sendText(token, chatId, "Последняя оценка отменена (" + removed.points + " баллов). Теперь выберите страну для " + POINTS[votes.length] + " баллов по списку выше.");
    return;
  }
  if (state.step === "confirm") {
    const answer = normalize(text);
    if (["отмена", "нет", "не отправлять", "cancel"].includes(answer)) return cancelFlow(db, profile, telegramId, token, chatId);
    if (!["да", "подтвердить", "отправить", "подтверждаю", "yes"].includes(answer)) {
      await sendText(token, chatId, "Ответьте «Подтвердить», чтобы сохранить бюллетень, или «Отмена», чтобы отказаться."); return;
    }
    await sendText(token, chatId, "Повторно проверяю открытое голосование и право голоса…");
    const kind = state.flow === "jury" ? "jury" : "televote";
    await saveVotingBallot(db, profile, kind, state);
    await saveSession(db, telegramId, profile.id, {});
    await sendText(token, chatId, kind === "jury" ? "✅ Оценки жюри приняты и сохранены. Спасибо за участие!" : "✅ Ваш телеголос принят. Спасибо за участие!");
    return;
  }
  if (state.step !== "target") {
    await sendText(token, chatId, "Сценарий голосования повреждён. Нажмите «Отмена» и начните заново."); return;
  }
  const ai = await normalizeAnswer(apiKey, model, "country, artist, song or number from the voting list", text);
  if (ai.intent === "cancel") return cancelFlow(db, profile, telegramId, token, chatId);
  if (ai.intent === "help") {
    const point = POINTS[(state.data.votes || []).length];
    await sendText(token, chatId, "Сейчас выбирается страна для " + point + " баллов. Напишите номер, страну, имя исполнителя или название песни из списка в начале голосования.");
    return;
  }
  const targets = state.targets || [];
  const selected = await chooseSubmissionFromMessage(ai.value, targets, apiKey, model);
  if (!selected) { await sendText(token, chatId, "Не смог однозначно определить страну. Отправьте её номер из списка или точное название."); return; }
  const votes = Array.isArray(state.data.votes) ? state.data.votes : [];
  if (votes.some((vote: any) => vote.submissionId === selected.id)) {
    await sendText(token, chatId, "Эта страна уже получила другую оценку в вашем бюллетене. Выберите другую."); return;
  }
  const point = POINTS[votes.length];
  votes.push({ submissionId: selected.id, points: point }); state.data.votes = votes;
  if (votes.length < 10) {
    await saveSession(db, telegramId, profile.id, state);
    await sendText(token, chatId, submissionCountry(selected) + " получила " + point + " баллов.\n\nТеперь выберите страну для " + POINTS[votes.length] + " баллов. Можно отправить номер, страну, исполнителя или песню из списка выше. Напишите «Назад», чтобы отменить последнюю оценку.");
    return;
  }
  state.step = "confirm";
  await saveSession(db, telegramId, profile.id, state);
  const summary = votes.map((vote: any) => {
    const row = targets.find((item: any) => String(item.id) === String(vote.submissionId));
    return vote.points + " — " + (row ? submissionCountry(row) : "Страна");
  }).join("\n");
  await sendText(token, chatId, "Ваш бюллетень:\n\n" + summary + "\n\n" +
    (state.flow === "jury" ? "Подтвердить отправку оценок жюри?" : "Подтвердить отправку телеголоса?") +
    "\n\nПосле подтверждения голос будет сохранён в системе SpringVision.");
}

async function cancelFlow(db: any, profile: any, telegramId: number, token: string, chatId: number) {
  await saveSession(db, telegramId, profile.id, {});
  await sendText(token, chatId, "Текущий сценарий отменён. Ничего не отправлено и не сохранено.", KEYBOARD);
}

async function sendUserStatus(db: any, profile: any, token: string, chatId: number) {
  const season = await latestSeason(db);
  if (!season) { await sendText(token, chatId, "Сейчас в SpringVision нет активного сезона."); return; }
  const [submissionResult, juryResult, televoteResult] = await Promise.all([
    db.from("submissions").select("status,artist,song_title,country_code,moderation_comment,created_at")
      .eq("season_id", season.id).eq("user_id", profile.id).order("created_at", { ascending: false }).limit(1).maybeSingle(),
    db.from("season_jury").select("user_id").eq("season_id", season.id).eq("user_id", profile.id).is("revoked_at", null).maybeSingle(),
    db.from("televote_ballots").select("id").eq("season_id", season.id).eq("voter_id", profile.id).maybeSingle(),
  ]);
  if (submissionResult.error || juryResult.error || televoteResult.error) throw new Error("Не удалось загрузить статус аккаунта.");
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
  else if (["жюри", "голос жюри", "оценки"].some((x) => menu.includes(normalize(x)))) intent = "jury";
  else if (["телеголосование", "телеголос", "проголосовать"].some((x) => menu.includes(normalize(x)))) intent = "televote";
  else if (["помощь", "help", "что умеешь"].some((x) => menu.includes(normalize(x)))) intent = "help";
  else if (["продолжить", "continue"].includes(menu)) intent = "continue";
  else if (["статус", "состояние"].includes(menu)) intent = "status";
  else if (["отмена", "cancel"].includes(menu)) intent = "cancel";
  else intent = await classifyIntent(apiKey, model, text);
  if (intent === "register") return beginRegistration(db, profile, telegramId, token, chatId);
  if (intent === "jury") return beginVoting(db, profile, telegramId, token, chatId, "jury");
  if (intent === "televote") return beginVoting(db, profile, telegramId, token, chatId, "televote");
  if (intent === "cancel") return cancelFlow(db, profile, telegramId, token, chatId);
  if (intent === "status" || intent === "help") return sendUserStatus(db, profile, token, chatId);
  if (intent === "continue") return resumeConversation(db, profile, telegramId, token, chatId);
  await sendText(token, chatId, "Я текстовый помощник SpringVision. Сейчас умею проводить регистрацию участника, принимать бюллетень жюри и телеголосование.\n\nКоманды: «статус» — проверить ваши возможности; «назад» — исправить предыдущий ответ; «отмена» — завершить сценарий. Голос сохраняется только после подтверждения.");
}

Deno.serve(async (request: Request) => {
  const token = Deno.env.get("SPRINGVISION_ASSISTANT_BOT_TOKEN");
  const supabaseUrl = Deno.env.get("SUPABASE_URL");
  const serviceRoleKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
  const openRouterKey = Deno.env.get("OPENROUTER_API_KEY");
  const model = Deno.env.get("OPENROUTER_MODEL") || "mistralai/mistral-small-3.2-24b-instruct";
  if (request.method === "GET") {
    let webhookConfigured = false;
    let webhookError: string | null = null;
    if (token && supabaseUrl && serviceRoleKey && openRouterKey) {
      try {
        const baseUrl = supabaseUrl.endsWith("/") ? supabaseUrl.slice(0, -1) : supabaseUrl;
        const webhookUrl = baseUrl + "/functions/v1/springvision-assistant";
        const expectedSecret = await sha256Hex("SpringVision Assistant webhook v1:" + token);
        await telegramCall(token, "setWebhook", {
          url: webhookUrl,
          secret_token: expectedSecret,
          allowed_updates: ["message", "callback_query"],
          drop_pending_updates: false,
        });
        await telegramCall(token, "setMyCommands", {
          commands: [
            { command: "start", description: "Запустить помощника" },
            { command: "help", description: "Помощь и доступные действия" },
            { command: "status", description: "Проверить статус аккаунта" },
            { command: "continue", description: "Продолжить незавершённый сценарий" },
            { command: "cancel", description: "Отменить текущий сценарий" },
          ],
        });
        webhookConfigured = true;
      } catch (error) {
        webhookError = error instanceof Error ? error.message : "Не удалось настроить Telegram webhook.";
        console.error("Assistant webhook setup failed:", webhookError);
      }
    }
    return json({
      ok: true, service: "SpringVision Text Assistant", status: "active",
      configured: Boolean(token && supabaseUrl && serviceRoleKey && openRouterKey),
      webhookConfigured, webhookError,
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
  const claimed = await db.from("springvision_assistant_updates").insert({ update_id: updateId }).select("update_id").maybeSingle();
  if (claimed.error?.code === "23505") return json({ ok: true, duplicate: true });
  if (claimed.error) { console.error("Assistant update claim failed:", claimed.error.message); return json({ ok: false, error: "Temporary database error." }, 503); }
  try {
    if (callback?.data === "check_link") await telegramCall(token, "answerCallbackQuery", { callback_query_id: callback.id });
    const text = String(message?.text || (callback?.data === "check_link" ? "Проверить привязку" : "")).trim();
    if (!message && callback?.data !== "check_link") return json({ ok: true, ignored: true });
    if (text.startsWith("/start") || text === "Начать") {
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
      return json({ ok: true });
    }
    if (text === "Проверить привязку" || callback?.data === "check_link") {
      const link = await findLink(db, telegramId);
      if (!link) {
        await sendText(token, chatId, "Пока не вижу подтверждения. Откройте основной бот по ссылке из предыдущего сообщения, нажмите START и затем проверьте ещё раз.");
        return json({ ok: true });
      }
      const profile = await loadProfile(db, telegramId);
      if (!profile) {
        await sendText(token, chatId, "Привязка подтверждена, но профиль SpringVision не найден. Откройте основное мини-приложение один раз и вернитесь сюда.");
        return json({ ok: true });
      }
      await sendText(token, chatId, "✅ Аккаунт привязан.\nЗдравствуйте, " + (profile.display_name || "участник") + "! Проверяю сохранённый прогресс…", KEYBOARD);
      await resumeConversation(db, profile, telegramId, token, chatId);
      return json({ ok: true });
    }
    const link = await findLink(db, telegramId);
    if (!link) { await startLink(db, token, chatId); return json({ ok: true }); }
    const profile = await loadProfile(db, telegramId);
    if (!profile) {
      await sendText(token, chatId, "Аккаунт пока не найден в SpringVision. Откройте основное мини-приложение один раз, затем вернитесь сюда.");
      return json({ ok: true });
    }
    if (["отмена", "/cancel"].includes(normalize(text))) {
      await cancelFlow(db, profile, telegramId, token, chatId);
      return json({ ok: true });
    }
    if (["статус", "состояние", "/status"].includes(normalize(text))) {
      await sendUserStatus(db, profile, token, chatId);
      return json({ ok: true });
    }
    if (["продолжить", "/continue"].includes(normalize(text))) {
      await resumeConversation(db, profile, telegramId, token, chatId);
      return json({ ok: true });
    }
    const state = await getSession(db, telegramId, profile.id);
    const menuAction = normalize(text);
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
      return json({ ok: true });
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
    return json({ ok: true });
  } catch (error) {
    console.error("SpringVision assistant error:", error);
    try { await sendText(token, chatId, error instanceof Error ? error.message : "Произошла ошибка. Попробуйте ещё раз."); } catch { /* delivery failure */ }
    return json({ ok: true, handled: "error" });
  }
});
