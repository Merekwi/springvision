import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, apikey, content-type, x-telegram-init-data",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

const POINTS = [12, 10, 8, 7, 6, 5, 4, 3, 2, 1];
const BUCKET = "springvision-private";
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json; charset=utf-8" },
  });

function equalHex(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}
function toHex(bytes: ArrayBuffer): string {
  return [...new Uint8Array(bytes)].map((b) => b.toString(16).padStart(2, "0")).join("");
}


async function sha256Hex(value: string) {
  return toHex(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value)));
}
function randomToken() {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  return [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function normalizeSongKey(value: string) {
  return String(value || "").normalize("NFKC").toLocaleLowerCase("en-US").replace(/[^\p{L}\p{N}]+/gu, "");
}

async function disqualifyExpiredSubmissionEdits(db: any, botToken: string) {
  const now = new Date().toISOString();
  const expiredResult = await db.from("submission_edit_tokens")
    .select("id,submission_id,season_id,user_id,original_song_title")
    .is("used_at", null).lte("expires_at", now);
  if (expiredResult.error) throw new Error("Не удалось проверить просроченные ссылки на изменение заявок: " + expiredResult.error.message);
  let disqualified = 0;
  for (const ticket of expiredResult.data || []) {
    const [submissionResult, profileResult] = await Promise.all([
      db.from("submissions").select("id,user_id,season_id,country_code,song_title,status")
        .eq("id", ticket.submission_id).eq("season_id", ticket.season_id).maybeSingle(),
      db.from("profiles").select("telegram_id").eq("id", ticket.user_id).maybeSingle()
    ]);
    if (submissionResult.error) throw new Error("Не удалось проверить заявку по истёкшей ссылке.");
    const submission = submissionResult.data;
    let wasDisqualified = false;
    if (submission && submission.user_id === ticket.user_id &&
        normalizeSongKey(submission.song_title) === normalizeSongKey(ticket.original_song_title) &&
        ["pending", "approved"].includes(submission.status)) {
      const update = await db.from("submissions").update({
        status: "rejected",
        moderation_comment: "Дисквалификация: дублирующаяся песня не была заменена в течение 24 часов после уведомления организатора.",
        reviewed_by: null,
        reviewed_at: now
      }).eq("id", submission.id).eq("status", submission.status);
      if (update.error) throw new Error("Не удалось применить дисквалификацию после пропущенного срока: " + update.error.message);

      await db.from("season_jury").update({ revoked_at: now })
        .eq("season_id", ticket.season_id).eq("user_id", ticket.user_id).is("revoked_at", null);
      if (profileResult.data?.telegram_id) {
        try {
          await sendTelegram(botToken, Number(profileResult.data.telegram_id),
            "Здравствуйте! Срок для исправления дублирующейся песни в заявке SpringVision истёк. Заявка США дисквалифицирована. При необходимости свяжитесь с организаторами конкурса.");
        } catch (error) {
          console.error("Could not notify participant about automatic disqualification:", ticket.submission_id, error);
        }
      }
      await db.from("audit_log").insert({
        actor_id: null,
        action: "submission_disqualified_duplicate_song_deadline",
        entity_type: "submission",
        entity_id: submission.id,
        details: { season_id: ticket.season_id, user_id: ticket.user_id, original_song_title: ticket.original_song_title }
      });
      disqualified++;
      wasDisqualified = true;
    }
    await db.from("submission_edit_tokens").update({ used_at: now, disqualified_at: wasDisqualified ? now : null })
      .eq("id", ticket.id).is("used_at", null);
  }
  return disqualified;
}

async function verifyTelegramInitData(initData: string, botToken: string) {
  const params = new URLSearchParams(initData);
  const receivedHash = params.get("hash");
  const authDate = Number(params.get("auth_date") || 0);
  const userRaw = params.get("user");
  if (!receivedHash || !userRaw || !Number.isFinite(authDate)) throw new Error("Не удалось проверить Telegram initData.");
  if (Math.abs(Date.now() / 1000 - authDate) > 86400) throw new Error("Сессия Telegram устарела. Откройте мини-приложение заново.");

  const checkString = [...params.entries()]
    .filter(([key]) => key !== "hash")
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([key, value]) => `${key}=${value}`)
    .join("\n");

  const encoder = new TextEncoder();
  // Telegram Web Apps validation: HMAC key is the literal "WebAppData",
  // and the bot token is the message.
  const botTokenKey = await crypto.subtle.importKey(
    "raw", encoder.encode("WebAppData"), { name: "HMAC", hash: "SHA-256" }, false, ["sign"],
  );
  const secret = await crypto.subtle.sign("HMAC", botTokenKey, encoder.encode(botToken));
  const signingKey = await crypto.subtle.importKey(
    "raw", secret, { name: "HMAC", hash: "SHA-256" }, false, ["sign"],
  );
  const calculatedHash = toHex(await crypto.subtle.sign("HMAC", signingKey, encoder.encode(checkString)));
  if (!equalHex(calculatedHash, receivedHash)) throw new Error("Подпись Telegram не прошла проверку.");

  const user = JSON.parse(userRaw);
  if (!user?.id || !Number.isSafeInteger(Number(user.id))) throw new Error("В данных Telegram нет корректного ID пользователя.");
  return {
    telegramId: Number(user.id),
    username: typeof user.username === "string" ? user.username : null,
    displayName: [user.first_name, user.last_name].filter((x) => typeof x === "string" && x.trim()).join(" ").slice(0, 160) || "Участник",
  };
}

async function sendTelegram(botToken: string, telegramId: number, text: string) {
  const response = await fetch(`https://api.telegram.org/bot${botToken}/sendMessage`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ chat_id: telegramId, text, disable_web_page_preview: true }),
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok || !data.ok) throw new Error(data.description || "Telegram sendMessage failed");
}




async function verifyGitHubActionsOidc(token: string) {
  const parts = token.split(".");
  if (parts.length !== 3) throw new Error("Недействительный GitHub Actions OIDC token.");
  const decode = (value: string) => {
    const normalized = value.replace(/-/g, "+").replace(/_/g, "/");
    const binary = atob(normalized.padEnd(Math.ceil(normalized.length / 4) * 4, "="));
    return new Uint8Array([...binary].map((char) => char.charCodeAt(0)));
  };
  const header = JSON.parse(new TextDecoder().decode(decode(parts[0])));
  const claims = JSON.parse(new TextDecoder().decode(decode(parts[1])));
  if (header.alg !== "RS256" || typeof header.kid !== "string") throw new Error("Недопустимый алгоритм GitHub OIDC.");
  if (claims.iss !== "https://token.actions.githubusercontent.com" ||
      !(claims.aud === "springvision-cron" || (Array.isArray(claims.aud) && claims.aud.includes("springvision-cron"))) ||
      claims.repository !== "Merekwi/springvision" ||
      claims.ref !== "refs/heads/main" ||
      claims.workflow_ref !== "Merekwi/springvision/.github/workflows/jury-shame-report.yml@refs/heads/main" ||
      Number(claims.exp) < Date.now() / 1000 ||
      Number(claims.iat) > Date.now() / 1000 + 60) {
    throw new Error("GitHub Actions OIDC token не соответствует разрешённому workflow.");
  }
  const keysResponse = await fetch("https://token.actions.githubusercontent.com/.well-known/jwks");
  if (!keysResponse.ok) throw new Error("Не удалось получить ключи проверки GitHub OIDC.");
  const jwks = await keysResponse.json();
  const jwk = (jwks.keys || []).find((key: any) => key.kid === header.kid);
  if (!jwk) throw new Error("Ключ GitHub OIDC не найден.");
  const publicKey = await crypto.subtle.importKey(
    "jwk", jwk, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["verify"]
  );
  const valid = await crypto.subtle.verify(
    "RSASSA-PKCS1-v1_5", publicKey, decode(parts[2]),
    new TextEncoder().encode(parts[0] + "." + parts[1])
  );
  if (!valid) throw new Error("Подпись GitHub OIDC token недействительна.");
  return true;
}

async function sendOwnerJuryReport(db: any, botToken: string, ownerTelegramId: number) {
  const active = await db.from("seasons")
    .select("id,title,season_number,jury_deadline")
    .eq("status", "jury_voting").eq("jury_voting_open", true);
  if (active.error) throw new Error("Не удалось получить сезоны для таблицы позора: " + active.error.message);
  let sent = 0, skipped = 0, failed = 0;
  for (const season of active.data || []) {
    const [juryResult, votesResult, submissionsResult] = await Promise.all([
      db.from("season_jury").select("user_id,submission_id")
        .eq("season_id", season.id).is("revoked_at", null),
      db.from("jury_votes").select("juror_id").eq("season_id", season.id),
      db.from("submissions").select("id,user_id,country_code,countries(name)")
        .eq("season_id", season.id).eq("status", "approved")
    ]);
    if (juryResult.error || votesResult.error || submissionsResult.error) {
      throw new Error("Не удалось собрать таблицу позора для сезона " + season.title);
    }
    const jurors = juryResult.data || [];
    if (!jurors.length) continue;
    const voted = new Set((votesResult.data || []).map((row: any) => String(row.juror_id)));
    const pending = jurors.filter((row: any) => !voted.has(String(row.user_id)));
    const stateResult = await db.from("springvision_jury_report_state")
      .select("last_sent_at,completed_notified_at").eq("season_id", season.id).maybeSingle();
    if (stateResult.error) throw new Error("Не удалось прочитать состояние отчёта: " + stateResult.error.message);
    const state = stateResult.data || {};
    const profilesResult = await db.from("profiles").select("id,display_name,telegram_username")
      .in("id", jurors.map((row: any) => row.user_id));
    if (profilesResult.error) throw new Error("Не удалось получить имена жюри.");
    const profiles = new Map((profilesResult.data || []).map((row: any) => [String(row.id), row]));
    const submissions = submissionsResult.data || [];
    const submissionById = new Map(submissions.map((row: any) => [String(row.id), row]));
    const submissionByUser = new Map(submissions.map((row: any) => [String(row.user_id), row]));

    if (!pending.length) {
      if (state.completed_notified_at) continue;
      const message = `🏁 SPRINGVISION · ${season.title}\n\nВсе представители жюри проголосовали. Таблица позора закрыта.\n\nВсего жюри: ${jurors.length}/${jurors.length}.`;
      try {
        await sendTelegram(botToken, ownerTelegramId, message);
        await db.from("springvision_jury_report_state").upsert({
          season_id: season.id, last_sent_at: new Date().toISOString(),
          completed_notified_at: new Date().toISOString(), updated_at: new Date().toISOString()
        }, { onConflict: "season_id" });
        sent++;
      } catch (error) {
        console.error("Could not send completed jury report:", season.id, error);
        failed++;
      }
      continue;
    }

    const lastSent = state.last_sent_at ? Date.parse(state.last_sent_at) : 0;
    if (Date.now() - lastSent < 5 * 60 * 60 * 1000) { skipped++; continue; }
    const lines = pending.map((juror: any, index: number) => {
      const submission = (juror.submission_id && submissionById.get(String(juror.submission_id))) ||
        submissionByUser.get(String(juror.user_id));
      const relation = submission?.countries;
      const country = (Array.isArray(relation) ? relation[0]?.name : relation?.name) ||
        submission?.country_code || "Страна не указана";
      const profile: any = profiles.get(String(juror.user_id));
      const username = String(profile?.telegram_username || "").trim().replace(/^@+/, "");
      const handle = username ? "@" + username : "username не указан";
      return `${index + 1}. ${country} — ${handle}`;
    });
    const deadline = season.jury_deadline
      ? new Date(season.jury_deadline).toLocaleString("ru-RU", { timeZone: "Europe/Moscow" })
      : "не установлен";
    const message = `🚨 SPRINGVISION · ТАБЛИЦА ПОЗОРА\nСезон: ${season.title}\n\n${lines.join("\n")}\n\nНе проголосовали: ${pending.length} из ${jurors.length}\nДедлайн: ${deadline}\n\nСледующая проверка — через 5 часов.`;
    try {
      await sendTelegram(botToken, ownerTelegramId, message);
      await db.from("springvision_jury_report_state").upsert({
        season_id: season.id, last_sent_at: new Date().toISOString(),
        updated_at: new Date().toISOString()
      }, { onConflict: "season_id" });
      sent++;
    } catch (error) {
      console.error("Could not send jury shame report:", season.id, error);
      failed++;
    }
  }
  return { juryReportsSent: sent, juryReportsSkipped: skipped, juryReportsFailed: failed };
}

async function runJuryCron(db: any, botToken: string, ownerTelegramId: number) {
  const disqualifiedCorrections = await disqualifyExpiredSubmissionEdits(db, botToken);
  const now = Date.now();
  const seasonsResult = await db.from("seasons").select("id,title,jury_deadline").eq("status","jury_voting").eq("jury_voting_open",true);
  if (seasonsResult.error) throw new Error(seasonsResult.error.message);
  let remindersSent = 0, remindersFailed = 0, randomBallots = 0, closedSeasons = 0;
  for (const season of seasonsResult.data || []) {
    const juriesResult = await db.from("season_jury").select("user_id,submission_id").eq("season_id",season.id).is("revoked_at",null);
    const submissionsResult = await db.from("submissions").select("id,user_id").eq("season_id",season.id).eq("status","approved");
    const votesResult = await db.from("jury_votes").select("juror_id").eq("season_id",season.id);
    if (juriesResult.error || submissionsResult.error || votesResult.error) throw new Error("Не удалось проверить состояние жюри.");
    const juries = juriesResult.data || [];
    const submissions = submissionsResult.data || [];
    const voted = new Set((votesResult.data || []).map((row: any) => row.juror_id));
    const deadlinePassed = Boolean(season.jury_deadline && now >= Date.parse(season.jury_deadline));
    for (const juror of juries) {
      if (voted.has(juror.user_id)) continue;
      if (deadlinePassed) {
        const ownId = juror.submission_id || submissions.find((row: any) => row.user_id === juror.user_id)?.id || null;
        const eligible = submissions.filter((row: any) => row.id !== ownId);
        for (let i=eligible.length-1;i>0;i--) {
          const j=crypto.getRandomValues(new Uint32Array(1))[0]%(i+1);
          [eligible[i],eligible[j]]=[eligible[j],eligible[i]];
        }
        if (eligible.length < 10) continue;
        const ballot = await db.from("jury_votes").insert(POINTS.map((points,index)=>({
          season_id:season.id,juror_id:juror.user_id,target_submission_id:eligible[index].id,points,is_random_fallback:true
        })));
        if (!ballot.error) randomBallots++;
        else if (ballot.error.code !== "23505") throw new Error("Не удалось создать резервный голос жюри: "+ballot.error.message);
      } else {
        const profileResult=await db.from("profiles").select("telegram_id").eq("id",juror.user_id).maybeSingle();
        if (!profileResult.data?.telegram_id) continue;
        try {
          await sendTelegram(botToken,Number(profileResult.data.telegram_id),`Напоминание SpringVision: вы ещё не отправили оценки жюри для сезона «${season.title}». Дедлайн: ${season.jury_deadline ? new Date(season.jury_deadline).toLocaleString("ru-RU",{timeZone:"Europe/Moscow"}) : "не установлен"}.`);
          remindersSent++;
        } catch { remindersFailed++; }
      }
    }
    if (deadlinePassed) {
      await db.from("seasons").update({jury_voting_open:false}).eq("id",season.id);
      await db.from("audit_log").insert({actor_id:null,action:"jury_deadline_closed",entity_type:"season",entity_id:season.id,details:{random_ballots:randomBallots}});
      closedSeasons++;
    }
  }
  return json({ok:true,remindersSent,remindersFailed,randomBallots,closedSeasons,disqualifiedCorrections});
}


async function saveSpringVisionArchiveSnapshot(db: any, seasonId: string) {
  const [seasonResult, submissionsResult, juryVotesResult, ballotsResult] = await Promise.all([
    db.from("seasons")
      .select("id,season_number,title,status,overall_results_published,jury_voting_open,televote_open")
      .eq("id", seasonId).maybeSingle(),
    db.from("submissions")
      .select("id,country_code,artist,song_title,status,televote_adjustment,countries(name)")
      .eq("season_id", seasonId)
      .order("country_code", { ascending: true }),
    db.from("jury_votes")
      .select("target_submission_id,points")
      .eq("season_id", seasonId),
    db.from("televote_ballots")
      .select("id")
      .eq("season_id", seasonId),
  ]);
  if (seasonResult.error || !seasonResult.data) throw new Error("Сезон для архива не найден.");
  if (submissionsResult.error) throw new Error("Не удалось прочитать заявки для архива: " + submissionsResult.error.message);
  if (juryVotesResult.error) throw new Error("Не удалось прочитать оценки жюри для архива: " + juryVotesResult.error.message);
  if (ballotsResult.error) throw new Error("Не удалось прочитать телеголосование для архива: " + ballotsResult.error.message);

  const season = seasonResult.data;
  const submissions = submissionsResult.data || [];
  const participants = submissions.filter((row: any) => row.status === "approved");

  // Calculate the final order in memory. Scores and ballots are never stored in the archive.
  const totals = new Map<string, number>();
  for (const vote of juryVotesResult.data || []) {
    const id = String(vote.target_submission_id);
    totals.set(id, (totals.get(id) || 0) + Number(vote.points || 0));
  }
  const ballotIds = (ballotsResult.data || []).map((row: any) => row.id);
  if (ballotIds.length) {
    const pointsResult = await db.from("televote_points")
      .select("target_submission_id,points")
      .in("ballot_id", ballotIds);
    if (pointsResult.error) throw new Error("Не удалось рассчитать места для архива: " + pointsResult.error.message);
    for (const vote of pointsResult.data || []) {
      const id = String(vote.target_submission_id);
      totals.set(id, (totals.get(id) || 0) + Number(vote.points || 0));
    }
  }

  for (const submission of participants) {
    const adjustment = Number(submission.televote_adjustment || 0);
    if (adjustment) {
      const id = String(submission.id);
      totals.set(id, (totals.get(id) || 0) + adjustment);
    }
  }

  const countryName = (row: any) => {
    const relation = Array.isArray(row.countries) ? row.countries[0] : row.countries;
    return relation?.name || String(row.country_code || "").toUpperCase();
  };
  const finalAvailable = ["finished", "archived"].includes(season.status)
    && !season.jury_voting_open && !season.televote_open;
  const ranking = [...participants].sort((a: any, b: any) => {
    const scoreA = totals.get(String(a.id)) || 0;
    const scoreB = totals.get(String(b.id)) || 0;
    return scoreB - scoreA || countryName(a).localeCompare(countryName(b), "ru");
  });
  const placements = new Map<string, number>();
  if (finalAvailable) ranking.forEach((row: any, index: number) => placements.set(String(row.id), index + 1));

  // One short text-only record for each application. No URLs, file paths, photos, scores or user data.
  const entries = submissions.map((row: any) => ({
    country_name: countryName(row),
    artist: String(row.artist || ""),
    song_title: String(row.song_title || ""),
    placement: placements.get(String(row.id)) ?? null,
  }));

  const now = new Date().toISOString();
  const snapshot = {
    source_season_id: season.id,
    season_number: season.season_number,
    season_title: season.title,
    is_public: Boolean(finalAvailable && season.overall_results_published),
    archived_at: now,
    updated_at: now,
    entries,
  };
  const saved = await db.from("springvision_archive_seasons")
    .upsert(snapshot, { onConflict: "source_season_id" })
    .select("*").single();
  if (saved.error) throw new Error("Не удалось сохранить снимок архива: " + saved.error.message);
  return saved.data;
}


Deno.serve(async (request) => {
  if (request.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });
  if (request.method !== "POST") return json({ error: "Используйте POST." }, 405);

  const supabaseUrl = Deno.env.get("SUPABASE_URL");
  const serviceRoleKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
  const botToken = Deno.env.get("TELEGRAM_BOT_TOKEN");
  const ownerIdRaw = Deno.env.get("SPRINGVISION_OWNER_TELEGRAM_ID");
  if (!supabaseUrl || !serviceRoleKey || !botToken || !ownerIdRaw) {
    return json({ error: "Сервер не настроен: проверьте переменные окружения Edge Function." }, 503);
  }

  let form: FormData | null = null;
  let body: Record<string, unknown> = {};
  try {
    if ((request.headers.get("content-type") || "").includes("multipart/form-data")) {
      form = await request.formData();
      body = Object.fromEntries([...form.entries()].filter(([, value]) => typeof value === "string")) as Record<string, unknown>;
    } else {
      body = await request.json();
    }
  } catch {
    return json({ error: "Некорректное тело запроса." }, 400);
  }

  const action = String(body.action || "");
  const db = createClient(supabaseUrl, serviceRoleKey, { auth: { persistSession: false, autoRefreshToken: false } });

  const withUbmMediaUrls = async (rows: any[]) => Promise.all((rows || []).map(async (entry: any) => {
    const sign = async (path: string | null) => {
      if (!path) return null;
      const result = await db.storage.from(BUCKET).createSignedUrl(path, 3600);
      if (result.error) {
        console.error("Could not sign UBM media URL:", entry.id, result.error);
        return null;
      }
      return result.data?.signedUrl || null;
    };
    const [recap_url, performer_photo_url] = await Promise.all([
      sign(entry.recap_storage_path || null),
      sign(entry.performer_photo_storage_path || null)
    ]);
    const { recap_storage_path, performer_photo_storage_path, ...safeEntry } = entry;
    return { ...safeEntry, recap_url, performer_photo_url };
  }));


  if (action === "submission_edit_info" || action === "submission_edit_submit") {
    const token = String(body.token || "");
    if (!/^[a-f0-9]{64}$/.test(token)) return json({ error: "Персональная ссылка недействительна." }, 400);
    const tokenHash = await sha256Hex(token);
    const tokenResult = await db.from("submission_edit_tokens")
      .select("id,submission_id,season_id,user_id,original_song_title,expires_at,used_at,disqualified_at")
      .eq("token_hash", tokenHash).maybeSingle();
    if (tokenResult.error || !tokenResult.data) return json({ error: "Ссылка не найдена или недействительна." }, 404);
    const ticket = tokenResult.data;
    if (ticket.used_at) return json({ error: ticket.disqualified_at ? "Срок исправления истёк, заявка дисквалифицирована." : "Эта ссылка уже использована." }, 410);
    if (Date.parse(ticket.expires_at) <= Date.now()) return json({ error: "Срок действия ссылки истёк. Он составлял ровно 24 часа с момента отправки уведомления." }, 410);

    const [submissionResult, seasonResult] = await Promise.all([
      db.from("submissions").select("id,season_id,user_id,country_code,artist,song_title,performance_url,status,recap_storage_path")
        .eq("id", ticket.submission_id).eq("season_id", ticket.season_id).maybeSingle(),
      db.from("seasons").select("id,title,status,registration_closes_at").eq("id", ticket.season_id).maybeSingle()
    ]);
    if (submissionResult.error || !submissionResult.data || submissionResult.data.user_id !== ticket.user_id) {
      return json({ error: "Заявка не найдена или доступ к ней больше недоступен." }, 404);
    }
    if (seasonResult.error || !seasonResult.data) return json({ error: "Сезон не найден." }, 404);
    const submission = submissionResult.data;
    const season = seasonResult.data;
    if (season.status !== "registration" || !season.registration_closes_at || Date.now() > Date.parse(season.registration_closes_at)) {
      return json({ error: "Регистрация сезона закрыта. Изменение заявки недоступно." }, 410);
    }

    if (action === "submission_edit_info") {
      const countryResult = await db.from("countries").select("name").eq("code", submission.country_code).maybeSingle();
      return json({
        ok: true, seasonTitle: season.title, countryCode: submission.country_code,
        countryName: countryResult.data?.name || submission.country_code.toUpperCase(),
        artist: submission.artist, songTitle: submission.song_title,
        performanceUrl: submission.performance_url, expiresAt: ticket.expires_at
      });
    }

    if (!form) return json({ error: "Откройте форму редактирования по персональной ссылке." }, 400);
    const artist = String(body.artist || "").trim();
    const songTitle = String(body.songTitle || "").trim();
    const performanceUrl = String(body.performanceUrl || "").trim();
    if (!artist || artist.length > 120 || !songTitle || songTitle.length > 160 || !/^https?:\/\//i.test(performanceUrl)) {
      return json({ error: "Укажите исполнителя, новое название песни и корректную ссылку на выступление." }, 400);
    }
    if (normalizeSongKey(songTitle) === normalizeSongKey(ticket.original_song_title)) {
      return json({ error: "Нужно заменить песню на другую композицию, а не оставить прежнее название." }, 400);
    }

    const othersResult = await db.from("submissions").select("id,song_title")
      .eq("season_id", ticket.season_id).in("status", ["pending", "approved"]).neq("id", ticket.submission_id);
    if (othersResult.error) throw new Error("Не удалось проверить уникальность новой песни: " + othersResult.error.message);
    const duplicate = (othersResult.data || []).find((row: any) => normalizeSongKey(row.song_title) === normalizeSongKey(songTitle));
    if (duplicate) return json({ error: "Эта песня уже представлена другой страной. Выберите уникальную композицию." }, 409);

    const recapValue = form.get("recap");
    if (!(recapValue instanceof File) || !recapValue.size) {
      return json({ error: "Прикрепите новый 30-секундный рекап для выбранной песни." }, 400);
    }
    const recap = recapValue;
    if (recap.size > 50 * 1024 * 1024 || !["video/mp4", "video/webm", "video/quicktime"].includes(recap.type)) {
      return json({ error: "Новый рекап должен быть MP4, WebM или MOV и не превышать 50 МБ." }, 400);
    }

    let newRecapPath: string | null = null;
    {
      const safeName = recap.name.replace(/[^a-zA-Z0-9._-]/g, "_").slice(-80) || "updated-recap";
      newRecapPath = "recaps/" + ticket.season_id + "/" + ticket.submission_id + "/correction-" + crypto.randomUUID() + "-" + safeName;
      const uploaded = await db.storage.from(BUCKET).upload(newRecapPath, recap, { contentType: recap.type, upsert: false });
      if (uploaded.error) throw new Error("Не удалось загрузить новый рекап: " + uploaded.error.message);
    }

    const claimed = await db.from("submission_edit_tokens")
      .update({ used_at: new Date().toISOString() })
      .eq("id", ticket.id).is("used_at", null).gt("expires_at", new Date().toISOString())
      .select("id").maybeSingle();
    if (claimed.error || !claimed.data) {
      if (newRecapPath) await db.storage.from(BUCKET).remove([newRecapPath]);
      return json({ error: "Ссылка уже использована или срок её действия истёк." }, 410);
    }

    const oldRecapPath = submission.recap_storage_path;
    const now = new Date().toISOString();
    const updated = await db.from("submissions").update({
      artist, song_title: songTitle, performance_url: performanceUrl,
      ...(newRecapPath ? { recap_storage_path: newRecapPath } : {}),
      status: "pending",
      moderation_comment: "Заявка изменена участником после уведомления организатора и ожидает повторной модерации.",
      reviewed_by: null, reviewed_at: null
    }).eq("id", ticket.submission_id).eq("user_id", ticket.user_id).select("id,status").single();
    if (updated.error) {
      await db.from("submission_edit_tokens").update({ used_at: null }).eq("id", ticket.id);
      if (newRecapPath) await db.storage.from(BUCKET).remove([newRecapPath]);
      throw new Error("Не удалось обновить заявку: " + updated.error.message);
    }

    await db.from("season_jury").update({ revoked_at: now })
      .eq("season_id", ticket.season_id).eq("user_id", ticket.user_id).is("revoked_at", null);
    if (newRecapPath && submission.recap_storage_path) {
      const removed = await db.storage.from(BUCKET).remove([submission.recap_storage_path]);
      if (removed.error) console.error("New recap saved but old recap cleanup failed:", ticket.submission_id, removed.error);
    }
    await db.from("audit_log").insert({
      actor_id: null, action: "submission_updated_via_one_time_link",
      entity_type: "submission", entity_id: ticket.submission_id,
      details: { season_id: ticket.season_id, user_id: ticket.user_id, recap_replaced: Boolean(newRecapPath) }
    });
    try { await saveSpringVisionArchiveSnapshot(db, ticket.season_id); }
    catch (archiveError) { console.error("Submission correction saved, but archive snapshot refresh failed:", ticket.submission_id, archiveError); }
    return json({ ok: true, message: "Заявка обновлена и отправлена на повторную модерацию. Персональная ссылка больше не действует." });
  }

  if (action === "jury_photo_info" || action === "jury_photo_upload") {
    const token=String(body.token||"");
    if(!/^[a-f0-9]{64}$/.test(token)) return json({error:"Ссылка недействительна."},400);
    const tokenHash=await sha256Hex(token);
    const tokenResult=await db.from("springvision_photo_dispatch_tokens").select("season_id,juror_id,submission_id,country_code,expires_at,used_at").eq("token_hash",tokenHash).maybeSingle();
    if(tokenResult.error||!tokenResult.data) return json({error:"Ссылка не найдена или недействительна."},404);
    const ticket=tokenResult.data;
    if(Date.parse(ticket.expires_at)<Date.now()) return json({error:"Срок действия ссылки истёк."},410);
    if(ticket.used_at) return json({error:"Эта ссылка уже использована. Фото уже было отправлено."},410);
    const submissionResult=await db.from("submissions").select("id,country_code,artist,song_title,performer_photo_storage_path").eq("id",ticket.submission_id).eq("season_id",ticket.season_id).maybeSingle();
    if(submissionResult.error||!submissionResult.data) return json({error:"Заявка не найдена."},404);
    const submission=submissionResult.data;
    if(action==="jury_photo_info"){
      let currentPhotoUrl=null;
      if(submission.performer_photo_storage_path){const signed=await db.storage.from(BUCKET).createSignedUrl(submission.performer_photo_storage_path,1800);currentPhotoUrl=signed.data?.signedUrl||null;}
      const seasonResult=await db.from("seasons").select("title").eq("id",ticket.season_id).maybeSingle();
      return json({ok:true,countryCode:submission.country_code,artist:submission.artist,songTitle:submission.song_title,seasonTitle:seasonResult.data?.title||"SpringVision",currentPhotoUrl});
    }
    if(!form) return json({error:"Прикрепите изображение."},400);
    const file=form.get("file");
    if(!(file instanceof File)||!file.size||file.size>10*1024*1024) return json({error:"Изображение должно быть не пустым и не превышать 10 МБ."},400);
    if(!["image/png","image/jpeg","image/webp"].includes(file.type)) return json({error:"Поддерживаются PNG, JPG и WebP."},400);
    const ext=file.type==="image/png"?"png":file.type==="image/webp"?"webp":"jpg";
    const path=`performer-photos/${ticket.season_id}/${ticket.submission_id}/${crypto.randomUUID()}.${ext}`;
    const uploaded=await db.storage.from(BUCKET).upload(path,file,{contentType:file.type,upsert:false});
    if(uploaded.error) return json({error:"Не удалось загрузить фото: "+uploaded.error.message},500);
    const updated=await db.from("submissions").update({performer_photo_storage_path:path}).eq("id",ticket.submission_id).eq("season_id",ticket.season_id).select("id").single();
    if(updated.error) return json({error:"Фото загружено, но не удалось привязать его к заявке: "+updated.error.message},500);
    await db.from("springvision_photo_dispatch_tokens").update({used_at:new Date().toISOString()}).eq("token_hash",tokenHash);
    return json({ok:true,message:"Фото представителя успешно сохранено."});
  }


  if (action === "check_us_duplicate_song_deadline") {
    const submissionId = String(body.submissionId || "");
    if (submissionId !== "efba7123-dbba-4ab8-9405-a2a5785ed575") {
      return json({ error: "Проверка недоступна для указанной заявки." }, 403);
    }
    const ticketResult = await db.from("submission_edit_tokens")
      .select("id,submission_id,season_id,user_id,original_song_title,expires_at,used_at,disqualified_at")
      .eq("submission_id", submissionId).maybeSingle();
    if (ticketResult.error) throw new Error("Не удалось проверить срок исправления заявки.");
    if (!ticketResult.data) return json({ ok: true, completed: true, reason: "no_ticket" });
    const ticket = ticketResult.data;
    if (ticket.used_at) {
      return json({ ok: true, completed: true, disqualified: Boolean(ticket.disqualified_at), reason: "already_closed" });
    }
    if (Date.now() < Date.parse(ticket.expires_at)) {
      return json({ ok: true, completed: false, expiresAt: ticket.expires_at });
    }

    const claimedAt = new Date().toISOString();
    const claim = await db.from("submission_edit_tokens")
      .update({ used_at: claimedAt, disqualified_at: claimedAt })
      .eq("id", ticket.id).is("used_at", null).lte("expires_at", claimedAt)
      .select("id").maybeSingle();
    if (claim.error || !claim.data) {
      const refreshed = await db.from("submission_edit_tokens").select("used_at,disqualified_at")
        .eq("id", ticket.id).maybeSingle();
      return json({ ok: true, completed: Boolean(refreshed.data?.used_at), disqualified: Boolean(refreshed.data?.disqualified_at) });
    }

    const submissionResult = await db.from("submissions")
      .select("id,season_id,user_id,country_code,artist,song_title,status")
      .eq("id", ticket.submission_id).eq("season_id", ticket.season_id).maybeSingle();
    if (submissionResult.error) {
      await db.from("submission_edit_tokens").update({ used_at: null, disqualified_at: null }).eq("id", ticket.id);
      throw new Error("Не удалось проверить заявку перед решением о дисквалификации.");
    }
    const submission = submissionResult.data;
    if (
      !submission ||
      submission.user_id !== ticket.user_id ||
      normalizeSongKey(submission.song_title) !== normalizeSongKey(ticket.original_song_title) ||
      !["pending", "approved"].includes(submission.status)
    ) {
      await db.from("submission_edit_tokens").update({ disqualified_at: null }).eq("id", ticket.id);
      return json({ ok: true, completed: true, disqualified: false, reason: "submission_corrected_or_closed" });
    }

    const update = await db.from("submissions").update({
      status: "rejected",
      moderation_comment: "Дисквалификация: дублирующаяся песня не была заменена в течение 24 часов после уведомления организатора.",
      reviewed_by: null,
      reviewed_at: claimedAt
    }).eq("id", submission.id).eq("status", submission.status);
    if (update.error) {
      await db.from("submission_edit_tokens").update({ used_at: null, disqualified_at: null }).eq("id", ticket.id);
      throw new Error("Не удалось дисквалифицировать заявку по истечении срока: " + update.error.message);
    }
    await db.from("season_jury").update({ revoked_at: claimedAt })
      .eq("season_id", ticket.season_id).eq("user_id", ticket.user_id).is("revoked_at", null);

    let notificationSent = false;
    const profileResult = await db.from("profiles").select("telegram_id").eq("id", ticket.user_id).maybeSingle();
    if (profileResult.data?.telegram_id) {
      try {
        await sendTelegram(botToken, Number(profileResult.data.telegram_id),
          "Здравствуйте! Срок для исправления дублирующейся песни в заявке SpringVision истёк. Заявка США дисквалифицирована, а право жюри на этот сезон отозвано. При необходимости свяжитесь с организаторами конкурса.");
        notificationSent = true;
      } catch (error) {
        console.error("Could not send duplicate-song disqualification notice:", submission.id, error);
      }
    }
    await db.from("audit_log").insert({
      actor_id: null,
      action: "submission_disqualified_duplicate_song_deadline",
      entity_type: "submission",
      entity_id: submission.id,
      details: { season_id: ticket.season_id, user_id: ticket.user_id, original_song_title: ticket.original_song_title }
    });
    return json({ ok: true, completed: true, disqualified: true, notificationSent });
  }

  if (action === "cron_jury_reminders") {
    const cronSecret = Deno.env.get("SPRINGVISION_CRON_SECRET") || "";
    const supplied = request.headers.get("x-cron-secret") || "";
    if (!cronSecret || !supplied || !equalHex(supplied, cronSecret)) return json({ error: "Unauthorized cron request." }, 401);
    try { return await runJuryCron(db, botToken, Number(ownerIdRaw)); }
    catch (error) { return json({ error: error instanceof Error ? error.message : "Ошибка фоновой задачи." }, 500); }
  }

  if (action === "cron_jury_shame_report") {
    const authorization = request.headers.get("authorization") || "";
    const token = authorization.startsWith("Bearer ") ? authorization.slice(7) : "";
    try {
      if (!token) throw new Error("Missing GitHub Actions OIDC token.");
      await verifyGitHubActionsOidc(token);
      const result = await sendOwnerJuryReport(db, botToken, Number(ownerIdRaw));
      return json({ ok: true, ...result });
    } catch (error) {
      console.error("Private jury report authorization or delivery failed:", error);
      return json({ error: error instanceof Error ? error.message : "Ошибка таблицы позора." }, 401);
    }
  }

  const initData = String(request.headers.get("x-telegram-init-data") || body.initData || "");
  let telegramUser;
  try {
    telegramUser = await verifyTelegramInitData(initData, botToken);
  } catch (error) {
    return json({ error: error instanceof Error ? error.message : "Ошибка авторизации Telegram." }, 401);
  }

  const isOwner = String(telegramUser.telegramId) === ownerIdRaw.trim();
  const profilePayload: Record<string, unknown> = {
    telegram_id: telegramUser.telegramId,
    telegram_username: telegramUser.username,
    display_name: telegramUser.displayName,
  };
  if (isOwner) profilePayload.role = "super_admin";

  const profileResult = await db.from("profiles")
    .upsert(profilePayload, { onConflict: "telegram_id" })
    .select("id,telegram_id,telegram_username,display_name,role")
    .single();
  if (profileResult.error || !profileResult.data) {
    return json({ error: "Не удалось создать профиль пользователя.", detail: profileResult.error?.message }, 500);
  }
  const profile = profileResult.data;
  const isAdmin = profile.role === "admin" || profile.role === "super_admin";

  const requireAdmin = () => {
    if (!isAdmin) throw new Error("Недостаточно прав: требуется администратор.");
  };
  const writeAudit = async (name: string, entityType: string, entityId?: string, details: Record<string, unknown> = {}) => {
    await db.from("audit_log").insert({ actor_id: profile.id, action: name, entity_type: entityType, entity_id: entityId || null, details });
  };
  const expireCountryReservations = async () => {
    const now = new Date().toISOString();
    const [longTermResult, temporaryResult] = await Promise.all([
      db.from("season_country_reservations")
        .update({ status: "expired", updated_at: now })
        .eq("status", "reserved").not("expires_at", "is", null).lte("expires_at", now),
      db.from("season_country_temporary_reservations")
        .update({ status: "expired", updated_at: now })
        .eq("status", "reserved").lte("expires_at", now)
    ]);
    if (longTermResult.error || temporaryResult.error) {
      throw new Error("Не удалось обновить сроки резерваций: " +
        (longTermResult.error?.message || temporaryResult.error?.message));
    }
  };
  const seasonById = async (id: string) => {
    const result = await db.from("seasons").select("*").eq("id", id).maybeSingle();
    if (result.error || !result.data) throw new Error("Сезон не найден.");
    return result.data;
  };

  const getUbmSettings = async () => {
    const result = await db.from("ubm_settings").select("*").eq("singleton", true).maybeSingle();
    if (result.error) throw new Error("Не удалось загрузить настройки UBM: " + result.error.message);
    if (!result.data) throw new Error("Настройки UBM ещё не созданы.");
    return result.data;
  };
  const getUbmStandings = async (roundNumber: number) => {
    const [entriesResult, ballotsResult] = await Promise.all([
      db.from("ubm_entries").select("id,entry_type,delegation_slot,artist,song_title,performance_url,status")
        .in("status", ["finalist", "winner"]),
      db.from("ubm_ballots").select("allocations").eq("round_number", roundNumber)
    ]);
    if (entriesResult.error) throw new Error("Не удалось загрузить финалистов: " + entriesResult.error.message);
    if (ballotsResult.error) throw new Error("Не удалось загрузить бюллетени UBM: " + ballotsResult.error.message);
    const totals = new Map<string, number>();
    for (const ballot of ballotsResult.data || []) {
      const allocations = Array.isArray(ballot.allocations) ? ballot.allocations : [];
      for (const item of allocations) {
        const entryId = String(item.entry_id || "");
        const points = Number(item.points || 0);
        if (entryId && Number.isInteger(points)) totals.set(entryId, (totals.get(entryId) || 0) + points);
      }
    }
    return (entriesResult.data || []).map((entry: any) => ({
      ...entry,
      points: totals.get(String(entry.id)) || 0
    })).sort((a: any, b: any) => b.points - a.points || String(a.song_title).localeCompare(String(b.song_title), "ru"));
  };

  const uploadFile = async (file: File, path: string) => {
    if (!file.size) throw new Error("Файл пустой.");
    if (file.size > 50 * 1024 * 1024) throw new Error("Файл превышает лимит 50 МБ.");
    const allowed = ["video/mp4", "video/webm", "video/quicktime", "image/png", "image/jpeg"];
    if (!allowed.includes(file.type)) throw new Error("Недопустимый тип файла.");
    const result = await db.storage.from(BUCKET).upload(path, file, { contentType: file.type, upsert: false });
    if (result.error) throw new Error("Не удалось загрузить файл: " + result.error.message);
    return path;
  };

  try {
    switch (action) {

      case "admin_photo_dispatch_status": {
        requireAdmin();
        const seasonResult=await db.from("seasons").select("id,season_number,title").eq("season_number",5).maybeSingle();
        if(seasonResult.error||!seasonResult.data) throw new Error("Сезон №5 не найден.");
        const juryResult=await db.from("season_jury").select("user_id").eq("season_id",seasonResult.data.id).is("revoked_at",null);
        if(juryResult.error) throw new Error(juryResult.error.message);
        const tokensResult=await db.from("springvision_photo_dispatch_tokens").select("juror_id,sent_at").eq("season_id",seasonResult.data.id);
        if(tokensResult.error) throw new Error(tokensResult.error.message);
        const sent=(tokensResult.data||[]).filter(x=>x.sent_at).length;
        return json({seasonTitle:seasonResult.data.title,total:(juryResult.data||[]).length,sent,complete:sent>0&&sent>=(juryResult.data||[]).length});
      }
      case "admin_send_jury_photo_requests": {
        requireAdmin();
        const seasonResult=await db.from("seasons").select("id,title").eq("season_number",5).maybeSingle();
        if(seasonResult.error||!seasonResult.data) throw new Error("Сезон №5 не найден.");
        const season=seasonResult.data;
        const juryResult=await db.from("season_jury").select("user_id,submission_id").eq("season_id",season.id).is("revoked_at",null);
        if(juryResult.error) throw new Error("Не удалось получить жюри: "+juryResult.error.message);
        const rows=juryResult.data||[];
        if(!rows.length) throw new Error("В сезоне нет действующих назначений жюри.");
        let sent=0,failed=0;
        for(const juror of rows){
          const existing=await db.from("springvision_photo_dispatch_tokens").select("token_hash,sent_at").eq("season_id",season.id).eq("juror_id",juror.user_id).maybeSingle();
          if(existing.error) throw new Error(existing.error.message);
          if(existing.data?.sent_at){sent++;continue;}
          const [profileResult,submissionResult]=await Promise.all([
            db.from("profiles").select("telegram_id").eq("id",juror.user_id).maybeSingle(),
            juror.submission_id
              ? db.from("submissions").select("id,country_code,artist,song_title").eq("id",juror.submission_id).eq("season_id",season.id).maybeSingle()
              : db.from("submissions").select("id,country_code,artist,song_title").eq("user_id",juror.user_id).eq("season_id",season.id).eq("status","approved").maybeSingle()
          ]);
          const telegramId=Number(profileResult.data?.telegram_id||0), submission=submissionResult.data;
          if(!telegramId||!submission){failed++;continue;}
          const token=randomToken(),tokenHash=await sha256Hex(token),expiresAt=new Date(Date.now()+14*86400000).toISOString();
          const saved=await db.from("springvision_photo_dispatch_tokens").upsert({
            token_hash:tokenHash,season_id:season.id,juror_id:juror.user_id,submission_id:submission.id,
            telegram_id:telegramId,country_code:submission.country_code,expires_at:expiresAt,used_at:null,sent_at:null,send_error:null
          },{onConflict:"season_id,juror_id"});
          if(saved.error){failed++;continue;}
          const link="https://merekwi.github.io/springvision/photo-upload.html?token="+token;
          const message=`Здравствуйте! Это команда SpringVision.

Приносим извинения: из-за технической ошибки фотография представителя могла не сохраниться или потеряться. Мы восстанавливаем фотографии для сезона «${season.title}».

Пожалуйста, откройте вашу персональную ссылку и загрузите фото заново. Даже если вы уже загружали фотографию и она отображается в приложении, просим подтвердить её повторной загрузкой, чтобы у нас точно сохранилась актуальная версия.

${link}

Ссылка действует 14 дней и предназначена только для вашей заявки. Спасибо за понимание!`;
          try{
            await sendTelegram(botToken,telegramId,message);
            await db.from("springvision_photo_dispatch_tokens").update({sent_at:new Date().toISOString(),send_error:null}).eq("token_hash",tokenHash);
            sent++;
          }catch(error){
            await db.from("springvision_photo_dispatch_tokens").update({send_error:error instanceof Error?error.message:"Telegram delivery failed"}).eq("token_hash",tokenHash);
            failed++;
          }
        }
        await writeAudit("jury_photo_recovery_dispatch","season",season.id,{sent,failed,total:rows.length});
        return json({ok:true,sent,failed,total:rows.length,complete:sent===rows.length});
      }

      case "public_ubm_entries": {
        const result = await db.from("ubm_entries")
          .select("id,delegation_slot,artist,song_title,performance_url,status,updated_at,recap_storage_path,performer_photo_storage_path")
          .eq("entry_type", "delegation")
          .in("status", ["approved", "finalist", "winner", "eliminated"])
          .order("delegation_slot", { ascending: true });
        if (result.error) throw new Error("Не удалось получить одобренные заявки делегации UBM: " + result.error.message);
        const entries = await withUbmMediaUrls(result.data || []);
        return json({
          entries: entries.map((entry: any) => ({
            id: entry.id, slot: entry.delegation_slot, artist: entry.artist,
            song_title: entry.song_title, performance_url: entry.performance_url,
            recap_url: entry.recap_url, performer_photo_url: entry.performer_photo_url,
            status: entry.status, updated_at: entry.updated_at
          }))
        });
      }
      case "ubm_poll_state": {
        const [settingsResult, songsResult, ownVoteResult] = await Promise.all([
          db.from("ubm_poll_settings").select("voting_open,opened_at,closed_at").eq("singleton", true).maybeSingle(),
          db.from("ubm_poll_songs").select("id,slot,artist,song_title,performance_url,recap_storage_path,recap_stream_uid,performer_photo_storage_path").order("slot", { ascending: true }),
          db.from("ubm_poll_votes").select("song_id").eq("voter_id", profile.id).maybeSingle()
        ]);
        if (settingsResult.error || !settingsResult.data) {
          throw new Error("Не удалось загрузить настройки нового голосования UBM.");
        }
        if (songsResult.error || ownVoteResult.error) {
          throw new Error("Не удалось загрузить песни и ваш голос UBM.");
        }

        const settings = settingsResult.data;
        // Interim totals are returned only to administrators. Everyone may see the final
        // tally after voting closes, but participants cannot inspect a live count.
        const canViewResults = isAdmin || !Boolean(settings.voting_open);
        let votes: any[] = [];
        if (canViewResults) {
          const votesResult = await db.from("ubm_poll_votes").select("song_id");
          if (votesResult.error) throw new Error("Не удалось загрузить результаты голосования UBM.");
          votes = votesResult.data || [];
        }

        const counts = new Map<string, number>();
        for (const vote of votes) {
          const key = String(vote.song_id);
          counts.set(key, (counts.get(key) || 0) + 1);
        }
        const songs = await Promise.all((songsResult.data || []).map(async (song: any) => {
          const [recap, photo] = await Promise.all([
            song.recap_storage_path ? db.storage.from(BUCKET).createSignedUrl(song.recap_storage_path, 3600) : Promise.resolve({ data: null }),
            song.performer_photo_storage_path ? db.storage.from(BUCKET).createSignedUrl(song.performer_photo_storage_path, 3600) : Promise.resolve({ data: null })
          ]);
          return {
            id: song.id, slot: song.slot, artist: song.artist, song_title: song.song_title,
            performance_url: song.performance_url,
            recap_url: recap.data?.signedUrl || null,
            recap_player_url: song.recap_stream_uid ? "https://iframe.videodelivery.net/" + song.recap_stream_uid : null,
            performer_photo_url: photo.data?.signedUrl || null,
            vote_count: canViewResults ? (counts.get(String(song.id)) || 0) : null
          };
        }));

        return json({
          settings: {
            voting_open: Boolean(settings.voting_open),
            has_opened: Boolean(settings.opened_at),
            opened_at: settings.opened_at,
            closed_at: settings.closed_at
          },
          songs,
          total_votes: canViewResults ? votes.length : null,
          already_voted: Boolean(ownVoteResult.data),
          my_vote_song_id: ownVoteResult.data?.song_id || null,
          can_edit_tracks: isAdmin && votes.length === 0 && !settings.voting_open,
          isAdmin,
          can_view_results: canViewResults
        });
      }

      case "admin_ubm_stream_test": {
        requireAdmin();
        const accountId = (Deno.env.get("CLOUDFLARE_ACCOUNT_ID") || "").trim();
        const apiToken = (Deno.env.get("CLOUDFLARE_STREAM_API_TOKEN") || "").trim();
        if (!accountId || !apiToken) {
          throw new Error("Не найдены CLOUDFLARE_ACCOUNT_ID и/или CLOUDFLARE_STREAM_API_TOKEN в Secrets Supabase.");
        }
        if (!/^[a-f0-9]{32}$/i.test(accountId)) throw new Error("CLOUDFLARE_ACCOUNT_ID имеет неверный формат.");
        const expiry = new Date(Date.now() + 5 * 60 * 1000).toISOString();
        const endpoint = "https://api.cloudflare.com/client/v4/accounts/" + accountId + "/stream/direct_upload";
        const response = await fetch(endpoint, {
          method: "POST",
          headers: { "Authorization": "Bearer " + apiToken, "Content-Type": "application/json" },
          body: JSON.stringify({
            maxDurationSeconds: 1,
            expiry,
            requireSignedURLs: false,
            meta: { name: "SpringVision connection test" }
          })
        });
        const payload = await response.json().catch(() => ({}));
        if (!response.ok || !payload.success || !payload.result?.uid || !payload.result?.uploadURL) {
          const details = Array.isArray(payload.errors)
            ? payload.errors.map((item: any) => item.message || String(item.code || "")).filter(Boolean).join("; ")
            : "";
          throw new Error("Cloudflare Stream отклонил проверку (" + response.status + ")" + (details ? ": " + details : ". Проверь Account ID и разрешение Stream Write."));
        }
        const uid = String(payload.result.uid);
        let cleanedUp = false;
        try {
          const remove = await fetch("https://api.cloudflare.com/client/v4/accounts/" + accountId + "/stream/" + uid, {
            method: "DELETE", headers: { "Authorization": "Bearer " + apiToken }
          });
          cleanedUp = remove.ok;
        } catch (error) {
          console.warn("Could not remove temporary Cloudflare Stream test upload:", uid, error);
        }
        await writeAudit("ubm_cloudflare_stream_connection_test", "ubm_poll", "1", {
          upload_url_created: true, temporary_upload_deleted: cleanedUp
        });
        return json({
          ok: true,
          upload_url_created: true,
          temporary_upload_deleted: cleanedUp,
          expires_at: cleanedUp ? null : expiry
        });
      }

      case "admin_ubm_stream_create_upload": {
        requireAdmin();
        const accountId = (Deno.env.get("CLOUDFLARE_ACCOUNT_ID") || "").trim();
        const apiToken = (Deno.env.get("CLOUDFLARE_STREAM_API_TOKEN") || "").trim();
        if (!accountId || !apiToken) {
          throw new Error("Cloudflare Stream не настроен: проверь Secrets Supabase.");
        }
        if (!/^[a-f0-9]{32}$/i.test(accountId)) throw new Error("CLOUDFLARE_ACCOUNT_ID имеет неверный формат.");
        const fileSize = Number(body.fileSize || 0);
        const fileName = String(body.fileName || "ubm-recap").replace(/[\\/\u0000-\u001f]/g, "_").slice(0, 180);
        const fileType = String(body.fileType || "").toLowerCase();
        if (!Number.isSafeInteger(fileSize) || fileSize < 1 || fileSize > 30 * 1024 * 1024 * 1024) {
          throw new Error("Размер файла должен быть от 1 байта до 30 ГБ, это максимальный размер Cloudflare Stream.");
        }
        if (!["video/mp4", "video/webm", "video/quicktime"].includes(fileType)) {
          throw new Error("Рекап должен быть в формате MP4, WebM или MOV.");
        }
        const endpoint = "https://api.cloudflare.com/client/v4/accounts/" + accountId + "/stream";
        const expiry = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString();
        if (fileSize <= 200 * 1024 * 1024) {
          const response = await fetch(endpoint + "/direct_upload", {
            method: "POST",
            headers: { "Authorization": "Bearer " + apiToken, "Content-Type": "application/json" },
            body: JSON.stringify({
              maxDurationSeconds: 3600,
              expiry,
              requireSignedURLs: false,
              creator: String(profile.telegram_id || "springvision"),
              meta: { name: fileName, source: "springvision-ubm-poll" }
            })
          });
          const payload = await response.json().catch(() => ({}));
          if (!response.ok || !payload.success || !payload.result?.uid || !payload.result?.uploadURL) {
            const details = Array.isArray(payload.errors)
              ? payload.errors.map((item: any) => item.message || String(item.code || "")).filter(Boolean).join("; ")
              : "";
            throw new Error("Cloudflare не создал ссылку для рекапа (" + response.status + ")" + (details ? ": " + details : "."));
          }
          return json({ ok: true, method: "post", uid: payload.result.uid, upload_url: payload.result.uploadURL });
        }

        const encode64 = (value: string) => {
          const bytes = new TextEncoder().encode(value);
          let binary = "";
          for (const byte of bytes) binary += String.fromCharCode(byte);
          return btoa(binary);
        };
        const metadata = [
          "name " + encode64(fileName),
          "filetype " + encode64(fileType),
          "maxDurationSeconds " + encode64("3600"),
          "expiry " + encode64(expiry)
        ].join(",");
        const response = await fetch(endpoint + "?direct_user=true", {
          method: "POST",
          headers: {
            "Authorization": "Bearer " + apiToken,
            "Tus-Resumable": "1.0.0",
            "Upload-Length": String(fileSize),
            "Upload-Metadata": metadata
          }
        });
        if (!response.ok) {
          const details = (await response.text().catch(() => "")).slice(0, 500);
          throw new Error("Cloudflare не создал resumable-ссылку (" + response.status + ")" + (details ? ": " + details : "."));
        }
        const uploadUrl = response.headers.get("Location") || "";
        const mediaId = response.headers.get("stream-media-id") || "";
        const uid = mediaId || (uploadUrl.match(/\/stream\/([a-f0-9]{32})(?:$|[?#])/i) || [])[1] || "";
        if (!uploadUrl || !/^[a-f0-9]{32}$/i.test(uid)) {
          throw new Error("Cloudflare вернул неполные данные для resumable-загрузки.");
        }
        return json({ ok: true, method: "tus", uid, upload_url: uploadUrl });
      }

      case "admin_ubm_stream_delete": {
        requireAdmin();
        const accountId = (Deno.env.get("CLOUDFLARE_ACCOUNT_ID") || "").trim();
        const apiToken = (Deno.env.get("CLOUDFLARE_STREAM_API_TOKEN") || "").trim();
        const uid = String(body.uid || "").trim();
        if (!accountId || !apiToken) throw new Error("Cloudflare Stream не настроен.");
        if (!/^[a-f0-9]{32}$/i.test(uid)) throw new Error("Недействительный ID видео Cloudflare.");
        const response = await fetch("https://api.cloudflare.com/client/v4/accounts/" + accountId + "/stream/" + uid, {
          method: "DELETE", headers: { "Authorization": "Bearer " + apiToken }
        });
        if (!response.ok && response.status !== 404) {
          const details = await response.text().catch(() => "");
          throw new Error("Не удалось удалить рекап из Cloudflare (" + response.status + "): " + details.slice(0, 300));
        }
        return json({ ok: true, deleted: response.ok });
      }

      case "ubm_poll_vote": {
        const songId = String(body.songId || "").trim();
        if (!songId) throw new Error("Выбери одну из трёх песен.");
        const settingsResult = await db.from("ubm_poll_settings")
          .select("voting_open").eq("singleton", true).maybeSingle();
        if (settingsResult.error || !settingsResult.data) throw new Error("Не удалось проверить статус голосования.");
        if (!settingsResult.data.voting_open) throw new Error("Голосование сейчас закрыто.");
        const [songsResult, existingVote] = await Promise.all([
          db.from("ubm_poll_songs").select("id").eq("id", songId).maybeSingle(),
          db.from("ubm_poll_votes").select("id").eq("voter_id", profile.id).maybeSingle()
        ]);
        if (songsResult.error || !songsResult.data) throw new Error("Выбранная песня не найдена в этом голосовании.");
        if (existingVote.error) throw new Error("Не удалось проверить, голосовал ли ты раньше.");
        if (existingVote.data) throw new Error("Ты уже отдал свой голос. Повторное голосование невозможно.");
        const saved = await db.from("ubm_poll_votes")
          .insert({ voter_id: profile.id, song_id: songId }).select("id").single();
        if (saved.error) {
          if (saved.error.code === "23505") throw new Error("Твой голос уже был принят. Повторно проголосовать нельзя.");
          throw new Error("Не удалось сохранить голос: " + saved.error.message);
        }
        await writeAudit("ubm_poll_vote_submitted", "ubm_poll", songId);
        return json({ ok: true });
      }

      case "admin_ubm_poll_save_tracks": {
        requireAdmin();
        const rawSongs = JSON.parse(String(body.songs || "[]")) as Array<Record<string, unknown>>;
        if (!Array.isArray(rawSongs) || rawSongs.length !== 3) throw new Error("Нужно заполнить ровно три песни.");
        const settingsResult = await db.from("ubm_poll_settings").select("voting_open").eq("singleton", true).maybeSingle();
        if (settingsResult.error || !settingsResult.data) throw new Error("Не удалось проверить настройки голосования.");
        if (settingsResult.data.voting_open) throw new Error("Сначала закрой голосование, прежде чем менять песни.");
        const voteCount = await db.from("ubm_poll_votes").select("id", { count: "exact", head: true });
        if (voteCount.error) throw new Error("Не удалось проверить наличие голосов.");
        if (Number(voteCount.count || 0) > 0) throw new Error("После первого голоса менять список песен нельзя, чтобы не исказить результаты.");
        const existing = await db.from("ubm_poll_songs").select("slot,recap_storage_path,recap_stream_uid,performer_photo_storage_path");
        if (existing.error) throw new Error("Не удалось загрузить текущие вложения.");
        const existingBySlot = new Map((existing.data || []).map((row: any) => [Number(row.slot), row]));
        const uploadsToDelete: string[] = [];
        const streamVideosToDelete: string[] = [];
        const songs = [];
        for (let index = 0; index < 3; index++) {
          const raw = rawSongs[index] || {};
          const slot = index + 1;
          const artist = String(raw.artist || "").trim();
          const songTitle = String(raw.song_title || raw.songTitle || "").trim();
          const performanceUrl = String(raw.performance_url || raw.performanceUrl || "").trim();
          if (!artist || artist.length > 120) throw new Error("Для песни №" + slot + " укажи исполнителя (до 120 символов).");
          if (!songTitle || songTitle.length > 160) throw new Error("Для песни №" + slot + " укажи название (до 160 символов).");
          let parsedUrl: URL;
          try { parsedUrl = new URL(performanceUrl); } catch { throw new Error("Для песни №" + slot + " укажи корректную ссылку."); }
          if (parsedUrl.protocol !== "https:") throw new Error("Ссылка на песню №" + slot + " должна начинаться с https://.");
          const old = existingBySlot.get(slot) as any;
          let recapPath = old?.recap_storage_path || null;
          let recapStreamUid = old?.recap_stream_uid || null;
          let photoPath = old?.performer_photo_storage_path || null;
          const requestedStreamUid = String(raw.recap_stream_uid || "").trim();
          const photo = form?.get("photo" + slot);
          if (requestedStreamUid && requestedStreamUid !== recapStreamUid) {
            if (!/^[a-f0-9]{32}$/i.test(requestedStreamUid)) throw new Error("Для рекапа №" + slot + " получен некорректный ID Cloudflare.");
            if (recapStreamUid) streamVideosToDelete.push(recapStreamUid);
            if (recapPath) uploadsToDelete.push(recapPath);
            recapPath = null;
            recapStreamUid = requestedStreamUid;
          }
          if (photo instanceof File && photo.size) {
            const types: Record<string,string> = { "image/jpeg":"jpg", "image/png":"png", "image/webp":"webp" };
            if (!types[photo.type]) throw new Error("Фото №" + slot + ": используй JPG, PNG или WebP.");
            const path = "ubm/poll/photos/" + slot + "/" + crypto.randomUUID() + "." + types[photo.type];
            const uploaded = await db.storage.from(BUCKET).upload(path, photo, { contentType: photo.type, upsert: false });
            if (uploaded.error) throw new Error("Не удалось загрузить фото №" + slot + ": " + uploaded.error.message);
            if (photoPath) uploadsToDelete.push(photoPath);
            photoPath = path;
          }
          songs.push({
            slot, artist, song_title: songTitle, performance_url: parsedUrl.toString(),
            recap_storage_path: recapPath, recap_stream_uid: recapStreamUid, performer_photo_storage_path: photoPath,
            updated_at: new Date().toISOString()
          });
        }
        const saved = await db.from("ubm_poll_songs").upsert(songs, { onConflict: "slot" })
          .select("id,slot,artist,song_title,performance_url,recap_storage_path,recap_stream_uid,performer_photo_storage_path").order("slot", { ascending: true });
        if (saved.error || (saved.data || []).length !== 3) throw new Error("Не удалось сохранить все три песни: " + (saved.error?.message || "неполный список"));
        if (uploadsToDelete.length) await db.storage.from(BUCKET).remove(uploadsToDelete);
        if (streamVideosToDelete.length) {
          const accountId = (Deno.env.get("CLOUDFLARE_ACCOUNT_ID") || "").trim();
          const apiToken = (Deno.env.get("CLOUDFLARE_STREAM_API_TOKEN") || "").trim();
          if (accountId && apiToken) {
            for (const uid of streamVideosToDelete) {
              try {
                await fetch("https://api.cloudflare.com/client/v4/accounts/" + accountId + "/stream/" + uid, {
                  method: "DELETE", headers: { "Authorization": "Bearer " + apiToken }
                });
              } catch (error) {
                console.warn("Could not remove replaced Cloudflare Stream video:", uid, error);
              }
            }
          }
        }
        const safeSongs = (saved.data || []).map((song: any) => ({
          id: song.id, slot: song.slot, artist: song.artist, song_title: song.song_title,
          performance_url: song.performance_url,
          recap_url: null,
          recap_player_url: song.recap_stream_uid ? "https://iframe.videodelivery.net/" + song.recap_stream_uid : null,
          performer_photo_url: null
        }));
        await writeAudit("ubm_poll_tracks_saved", "ubm_poll", "1", {
          songs: saved.data.map((song: any) => ({ slot: song.slot, artist: song.artist, song_title: song.song_title }))
        });
        return json({ ok: true, songs: safeSongs });
      }

      case "admin_ubm_poll_toggle": {
        requireAdmin();
        const open = body.open === true;
        const settingsResult = await db.from("ubm_poll_settings")
          .select("voting_open,opened_at,closed_at").eq("singleton", true).maybeSingle();
        if (settingsResult.error || !settingsResult.data) throw new Error("Не удалось загрузить настройки голосования.");
        const settings = settingsResult.data;
        if (open && !settings.voting_open) {
          const songsResult = await db.from("ubm_poll_songs").select("id,slot");
          if (songsResult.error || (songsResult.data || []).length !== 3) {
            throw new Error("Перед запуском заполни все три песни в панели администратора.");
          }
        }
        if (Boolean(settings.voting_open) === open) return json({ ok: true, voting_open: open });
        const now = new Date().toISOString();
        const updated = await db.from("ubm_poll_settings").update({
          voting_open: open,
          opened_at: open ? (settings.opened_at || now) : settings.opened_at,
          closed_at: open ? null : now,
          updated_at: now
        }).eq("singleton", true).select("voting_open,opened_at,closed_at").single();
        if (updated.error) throw new Error("Не удалось изменить статус голосования: " + updated.error.message);
        await writeAudit(open ? "ubm_poll_opened" : "ubm_poll_closed", "ubm_poll", "1");
        return json({ ok: true, ...updated.data });
      }

      case "ubm_public_state": {
        const settings = await getUbmSettings();
        const [publicEntriesResult, myEntriesResult, ballotResult] = await Promise.all([
          db.from("ubm_entries")
            .select("id,entry_type,delegation_slot,artist,song_title,performance_url,status,created_at,recap_storage_path,performer_photo_storage_path")
            .in("status", ["approved", "finalist", "winner", "eliminated"])
            .order("created_at", { ascending: true }),
          db.from("ubm_entries")
            .select("id,entry_type,delegation_slot,artist,song_title,performance_url,status,moderation_comment,created_at,recap_storage_path,performer_photo_storage_path")
            .eq("user_id", profile.id).eq("entry_type", "community")
            .order("created_at", { ascending: false }),
          settings.current_round > 0
            ? db.from("ubm_ballots").select("id").eq("round_number", settings.current_round).eq("voter_id", profile.id).maybeSingle()
            : Promise.resolve({ data: null, error: null })
        ]);
        if (publicEntriesResult.error || myEntriesResult.error || ballotResult.error) {
          throw new Error("Не удалось загрузить данные отбора UBM.");
        }
        const publicEntries = await withUbmMediaUrls(publicEntriesResult.data || []);
        const myEntries = await withUbmMediaUrls(myEntriesResult.data || []);
        let standings: any[] | null = null;
        if (settings.current_round > 0 && (isAdmin || settings.results_published)) {
          standings = await getUbmStandings(Number(settings.current_round));
        }
        return json({
          settings: {
            applications_open: settings.applications_open,
            voting_open: settings.voting_open,
            current_round: settings.current_round,
            stage: settings.stage,
            results_published: settings.results_published
          },
          profile: { id: profile.id, display_name: profile.display_name, telegram_username: profile.telegram_username },
          isAdmin,
          entries: publicEntries,
          myEntries,
          myEntryCount: myEntries.length,
          alreadyVoted: Boolean(ballotResult.data),
          standings
        });
      }

      case "ubm_submit_application": {
        const settings = await getUbmSettings();
        if (!settings.applications_open || settings.stage !== "registration") {
          throw new Error("Приём заявок UBM сейчас закрыт.");
        }
        if (!form) throw new Error("Прикрепи рекап и фотографию исполнителя.");
        const artist = String(body.artist || "").trim();
        const songTitle = String(body.songTitle || "").trim();
        const performanceUrl = String(body.performanceUrl || "").trim();
        if (!artist || artist.length > 120) throw new Error("Имя исполнителя должно содержать от 1 до 120 символов.");
        if (!songTitle || songTitle.length > 160) throw new Error("Название песни должно содержать от 1 до 160 символов.");
        if (!performanceUrl || performanceUrl.length > 2048) throw new Error("Добавь ссылку на песню.");
        let parsedUrl: URL;
        try { parsedUrl = new URL(performanceUrl); }
        catch { throw new Error("Проверь ссылку на песню."); }
        if (parsedUrl.protocol !== "https:") throw new Error("Ссылка должна начинаться с https://.");

        const recap = form.get("recap");
        const performerPhoto = form.get("performerPhoto");
        const recapTypes: Record<string, string> = { "video/mp4": "mp4", "video/webm": "webm", "video/quicktime": "mov" };
        const photoTypes: Record<string, string> = { "image/jpeg": "jpg", "image/png": "png", "image/webp": "webp" };
        if (!(recap instanceof File) || !recap.size) throw new Error("Прикрепи видео рекапа в формате MP4, WebM или MOV.");
        if (recap.size > 50 * 1024 * 1024) throw new Error("Рекап не должен превышать 50 МБ.");
        if (!recapTypes[recap.type]) throw new Error("Рекап должен быть в формате MP4, WebM или MOV.");
        if (!(performerPhoto instanceof File) || !performerPhoto.size) throw new Error("Прикрепи фотографию исполнителя.");
        if (performerPhoto.size > 10 * 1024 * 1024) throw new Error("Фото исполнителя не должно превышать 10 МБ.");
        if (!photoTypes[performerPhoto.type]) throw new Error("Фото должно быть в формате JPG, PNG или WebP.");

        const countResult = await db.from("ubm_entries").select("id", { count: "exact", head: true })
          .eq("entry_type", "community").eq("user_id", profile.id);
        if (countResult.error) throw new Error("Не удалось проверить количество твоих заявок.");
        if (Number(countResult.count || 0) >= 3) throw new Error("Можно отправить не более трёх заявок на одного участника.");

        const recapPath = "ubm/recaps/community/" + profile.id + "/" + crypto.randomUUID() + "." + recapTypes[recap.type];
        const photoPath = "ubm/performer-photos/community/" + profile.id + "/" + crypto.randomUUID() + "." + photoTypes[performerPhoto.type];
        const recapUpload = await db.storage.from(BUCKET).upload(recapPath, recap, { contentType: recap.type, upsert: false });
        if (recapUpload.error) throw new Error("Не удалось загрузить рекап: " + recapUpload.error.message);
        const photoUpload = await db.storage.from(BUCKET).upload(photoPath, performerPhoto, { contentType: performerPhoto.type, upsert: false });
        if (photoUpload.error) {
          await db.storage.from(BUCKET).remove([recapPath]);
          throw new Error("Не удалось загрузить фотографию исполнителя: " + photoUpload.error.message);
        }
        const saved = await db.from("ubm_entries").insert({
          entry_type: "community", user_id: profile.id, artist, song_title: songTitle,
          performance_url: parsedUrl.href, recap_storage_path: recapPath,
          performer_photo_storage_path: photoPath, status: "pending"
        }).select("id,artist,song_title,performance_url,status,created_at").single();
        if (saved.error) {
          await db.storage.from(BUCKET).remove([recapPath, photoPath]);
          throw new Error("Не удалось отправить заявку: " + saved.error.message);
        }
        await writeAudit("ubm_application_submitted", "ubm_entry", saved.data.id, {
          artist, song_title: songTitle, recap_attached: true, performer_photo_attached: true
        });
        return json({ ok: true, entry: saved.data });
      }

      case "ubm_televote_submit": {
        const settings = await getUbmSettings();
        if (!settings.voting_open || !["voting", "extra_round"].includes(settings.stage) || Number(settings.current_round) < 1) {
          throw new Error("Телеголосование UBM сейчас закрыто.");
        }
        const raw = body.allocations;
        if (!Array.isArray(raw) || raw.length < 3) throw new Error("Распредели 50 баллов минимум между тремя заявками.");
        const allocations = raw.map((item: any) => ({
          entry_id: String(item.entryId || item.entry_id || ""),
          points: Number(item.points)
        }));
        if (allocations.some((item: any) => !item.entry_id || !Number.isInteger(item.points) || item.points < 1 || item.points > 20)) {
          throw new Error("На одну заявку можно поставить от 1 до 20 баллов.");
        }
        if (new Set(allocations.map((item: any) => item.entry_id)).size !== allocations.length) {
          throw new Error("Нельзя распределить баллы одной заявке дважды.");
        }
        const total = allocations.reduce((sum: number, item: any) => sum + item.points, 0);
        if (total !== 50) throw new Error("Нужно распределить ровно 50 баллов. Сейчас распределено: " + total + ".");
        const targets = await db.from("ubm_entries").select("id").eq("status", "finalist")
          .in("id", allocations.map((item: any) => item.entry_id));
        if (targets.error || (targets.data || []).length !== allocations.length) {
          throw new Error("В бюллетене есть заявка, которая не участвует в этом туре.");
        }
        const saved = await db.from("ubm_ballots").insert({
          round_number: settings.current_round, voter_id: profile.id,
          allocations: allocations, total_points: 50
        }).select("id").single();
        if (saved.error) {
          if (saved.error.code === "23505") throw new Error("Ты уже голосовал в этом туре UBM.");
          throw new Error("Не удалось сохранить голос: " + saved.error.message);
        }
        await writeAudit("ubm_televote_submitted", "ubm_ballot", saved.data.id, { round: settings.current_round });
        return json({ ok: true, round: settings.current_round });
      }

      case "admin_ubm_list_applications": {
        requireAdmin();
        const result = await db.from("ubm_entries")
          .select("id,entry_type,delegation_slot,user_id,artist,song_title,performance_url,status,moderation_comment,created_at,recap_storage_path,performer_photo_storage_path")
          .order("created_at", { ascending: false });
        if (result.error) throw new Error("Не удалось загрузить заявки UBM: " + result.error.message);
        const userIds = [...new Set((result.data || []).map((entry: any) => entry.user_id).filter(Boolean))];
        let profilesById = new Map<string, any>();
        if (userIds.length) {
          const profilesResult = await db.from("profiles").select("id,display_name,telegram_username").in("id", userIds);
          if (profilesResult.error) throw new Error("Не удалось получить авторов заявок.");
          profilesById = new Map((profilesResult.data || []).map((item: any) => [String(item.id), item]));
        }
        const mediaEntries = await withUbmMediaUrls(result.data || []);
        const entries = mediaEntries.map((entry: any) => ({
          ...entry, applicant: entry.user_id ? profilesById.get(String(entry.user_id)) || null : null
        }));
        const settings = await getUbmSettings();
        const standings = settings.current_round > 0 ? await getUbmStandings(Number(settings.current_round)) : [];
        const ballotsResult = settings.current_round > 0
          ? await db.from("ubm_ballots").select("id").eq("round_number", settings.current_round)
          : { data: [], error: null };
        if (ballotsResult.error) throw new Error("Не удалось получить число голосов.");
        return json({ entries, settings, standings, ballotCount: (ballotsResult.data || []).length });
      }

      case "admin_ubm_review_application": {
        requireAdmin();
        const entryId = String(body.entryId || "");
        const decision = String(body.decision || "");
        const comment = String(body.comment || "").trim().slice(0, 1000);
        if (!entryId || !["approved", "rejected"].includes(decision)) throw new Error("Некорректное решение по заявке.");
        const settings = await getUbmSettings();
        if (settings.voting_open || settings.stage === "completed" || Number(settings.current_round) > 0) {
          throw new Error("После запуска телеголосования модерация закрыта.");
        }
        const current = await db.from("ubm_entries").select("id,entry_type,status").eq("id", entryId).maybeSingle();
        if (current.error || !current.data) throw new Error("Заявка не найдена.");
        if (current.data.status !== "pending") throw new Error("Заявка уже обработана.");
        const nextStatus = decision === "approved" && current.data.entry_type === "delegation" ? "finalist" : decision;
        const updated = await db.from("ubm_entries").update({
          status: nextStatus, moderation_comment: comment || null,
          reviewed_by: profile.id, reviewed_at: new Date().toISOString(), updated_at: new Date().toISOString()
        }).eq("id", entryId).eq("status", "pending")
          .select("id,entry_type,delegation_slot,user_id,artist,song_title,status,moderation_comment").maybeSingle();
        if (updated.error) throw new Error("Не удалось сохранить решение: " + updated.error.message);
        if (!updated.data) throw new Error("Заявка уже обработана или не найдена.");
        if (updated.data.user_id) {
          const applicant = await db.from("profiles").select("telegram_id").eq("id", updated.data.user_id).maybeSingle();
          if (applicant.data?.telegram_id) {
            const message = decision === "approved"
              ? "Ваша заявка «" + updated.data.song_title + "» исполнителя " + updated.data.artist +
                (updated.data.entry_type === "delegation"
                  ? " одобрена и автоматически допущена во второй тур SpringVision на United By Music."
                  : " одобрена для первого тура SpringVision на United By Music.")
              : "Ваша заявка «" + updated.data.song_title + "» исполнителя " + updated.data.artist + " отклонена." +
                (comment ? "\nКомментарий организаторов: " + comment : "");
            try { await sendTelegram(botToken, Number(applicant.data.telegram_id), message); }
            catch { /* The user may not have started the bot. */ }
          }
        }
        await writeAudit("ubm_application_" + decision, "ubm_entry", entryId, {
          comment, entry_type: updated.data.entry_type, delegation_slot: updated.data.delegation_slot,
          automatic_second_round: updated.data.entry_type === "delegation" && decision === "approved"
        });
        return json({ ok: true, entry: updated.data });
      }
      case "admin_ubm_set_finalists": {
        requireAdmin();
        const ids = Array.isArray(body.entryIds) ? [...new Set(body.entryIds.map((id: any) => String(id)))].filter(Boolean) : [];
        if (ids.length !== 10) throw new Error("Для второго тура выбери ровно десять пользовательских финалистов.");
        const settings = await getUbmSettings();
        if (settings.applications_open || settings.voting_open || settings.stage === "completed" || Number(settings.current_round) > 0) {
          throw new Error("Выбор финалистов нельзя менять после запуска голосования.");
        }
        const legacyDelegation = await db.from("ubm_entries").update({
          status: "finalist", updated_at: new Date().toISOString()
        }).eq("entry_type", "delegation").eq("status", "approved");
        if (legacyDelegation.error) throw new Error("Не удалось обновить автоматических финалистов делегации.");
        const selected = await db.from("ubm_entries").select("id,entry_type")
          .in("id", ids).eq("entry_type", "community").in("status", ["approved", "finalist", "eliminated"]);
        if (selected.error || (selected.data || []).length !== 10) {
          throw new Error("Все десять выбранных заявок должны быть пользовательскими и одобренными организаторами.");
        }
        const clear = await db.from("ubm_entries").update({ status: "eliminated", updated_at: new Date().toISOString() })
          .eq("entry_type", "community").in("status", ["approved", "finalist", "eliminated"]);
        if (clear.error) throw new Error("Не удалось обновить список пользовательских заявок: " + clear.error.message);
        const setFinalists = await db.from("ubm_entries").update({
          status: "finalist", moderation_comment: null, updated_at: new Date().toISOString()
        }).eq("entry_type", "community").in("id", ids);
        if (setFinalists.error) throw new Error("Не удалось сохранить финалистов: " + setFinalists.error.message);
        const delegationFinalists = await db.from("ubm_entries").select("id")
          .eq("entry_type", "delegation").eq("status", "finalist");
        if (delegationFinalists.error) throw new Error("Не удалось получить автоматических финалистов делегации.");
        const delegationCount = (delegationFinalists.data || []).length;
        const updatedSettings = await db.from("ubm_settings").update({
          stage: "shortlisting", results_published: false, updated_by: profile.id, updated_at: new Date().toISOString()
        }).eq("singleton", true);
        if (updatedSettings.error) throw new Error("Финалисты выбраны, но статус отбора не обновился: " + updatedSettings.error.message);
        await writeAudit("ubm_finalists_selected", "ubm_selection", undefined, {
          community_entry_ids: ids, community_finalists: ids.length, automatic_delegation_finalists: delegationCount
        });
        return json({ ok: true, communityFinalistCount: ids.length, delegationFinalistCount: delegationCount, finalistCount: ids.length + delegationCount });
      }
      case "admin_ubm_set_registration": {
        requireAdmin();
        const open = Boolean(body.open);
        const settings = await getUbmSettings();
        if (settings.voting_open || settings.stage === "completed" || Number(settings.current_round) > 0) {
          throw new Error("Нельзя менять регистрацию после начала голосования.");
        }
        const updated = await db.from("ubm_settings").update({
          applications_open: open, stage: open ? "registration" : "shortlisting",
          updated_by: profile.id, updated_at: new Date().toISOString()
        }).eq("singleton", true).select("*").single();
        if (updated.error) throw new Error("Не удалось изменить приём заявок: " + updated.error.message);
        await writeAudit(open ? "ubm_registration_opened" : "ubm_registration_closed", "ubm_selection");
        return json({ ok: true, settings: updated.data });
      }

      case "admin_ubm_open_voting": {
        requireAdmin();
        const settings = await getUbmSettings();
        if (settings.applications_open || settings.voting_open || settings.stage === "completed") {
          throw new Error("Сначала закрой приём заявок и предыдущее голосование.");
        }
        const legacyDelegation = await db.from("ubm_entries").update({
          status: "finalist", updated_at: new Date().toISOString()
        }).eq("entry_type", "delegation").eq("status", "approved");
        if (legacyDelegation.error) throw new Error("Не удалось обновить автоматических финалистов делегации.");
        const [finalists, pendingDelegation] = await Promise.all([
          db.from("ubm_entries").select("id,entry_type").eq("status", "finalist"),
          db.from("ubm_entries").select("id", { count: "exact", head: true })
            .eq("entry_type", "delegation").eq("status", "pending")
        ]);
        if (finalists.error || pendingDelegation.error) throw new Error("Не удалось проверить финалистов второго тура.");
        const communityFinalistCount = (finalists.data || []).filter((entry: any) => entry.entry_type === "community").length;
        const delegationFinalistCount = (finalists.data || []).filter((entry: any) => entry.entry_type === "delegation").length;
        if (communityFinalistCount !== 10) {
          throw new Error("Для второго тура нужно выбрать ровно десять пользовательских финалистов. Сейчас: " + communityFinalistCount + ".");
        }
        if (Number(pendingDelegation.count || 0) > 0) {
          throw new Error("Сначала одобри или отклони все заявки делегации. Одобренные автоматически попадут во второй тур.");
        }
        if (delegationFinalistCount > 5) throw new Error("Второй тур не может содержать больше пяти заявок делегации.");
        if (Number(settings.current_round) > 0) {
          if (!settings.results_published) throw new Error("Сначала опубликуй результаты предыдущего тура.");
          const previous = await getUbmStandings(Number(settings.current_round));
          const margin = previous.length > 1 ? Number(previous[0].points) - Number(previous[1].points) : 0;
          if (margin >= 100) throw new Error("Отрыв уже составляет не менее 100 баллов. Опубликуй победителя вместо дополнительного тура.");
        }
        const roundNumber = Number(settings.current_round || 0) + 1;
        const updated = await db.from("ubm_settings").update({
          voting_open: true, current_round: roundNumber,
          stage: roundNumber === 1 ? "voting" : "extra_round",
          results_published: false, updated_by: profile.id, updated_at: new Date().toISOString()
        }).eq("singleton", true).select("*").single();
        if (updated.error) throw new Error("Не удалось открыть телеголосование: " + updated.error.message);
        await writeAudit("ubm_televote_opened", "ubm_selection", undefined, {
          round: roundNumber, community_finalists: communityFinalistCount, delegation_finalists: delegationFinalistCount
        });
        return json({
          ok: true, settings: updated.data,
          communityFinalistCount, delegationFinalistCount,
          participantCount: communityFinalistCount + delegationFinalistCount
        });
      }
      case "admin_ubm_close_voting": {
        requireAdmin();
        const settings = await getUbmSettings();
        if (!settings.voting_open || Number(settings.current_round) < 1) throw new Error("Телеголосование уже закрыто.");
        const standings = await getUbmStandings(Number(settings.current_round));
        const margin = standings.length > 1 ? Number(standings[0].points) - Number(standings[1].points) : 0;
        const updated = await db.from("ubm_settings").update({
          voting_open: false, stage: "results", results_published: false,
          updated_by: profile.id, updated_at: new Date().toISOString()
        }).eq("singleton", true);
        if (updated.error) throw new Error("Не удалось закрыть голосование: " + updated.error.message);
        await writeAudit("ubm_televote_closed", "ubm_selection", undefined, { round: settings.current_round, margin });
        return json({ ok: true, standings, margin, requiresExtraRound: margin < 100 });
      }

      case "admin_ubm_publish_results": {
        requireAdmin();
        const settings = await getUbmSettings();
        if (settings.voting_open || Number(settings.current_round) < 1) throw new Error("Сначала закрой телеголосование.");
        const standings = await getUbmStandings(Number(settings.current_round));
        if (!standings.length) throw new Error("В этом туре пока нет финалистов.");
        const margin = standings.length > 1 ? Number(standings[0].points) - Number(standings[1].points) : 0;
        const finish = Boolean(body.finish);
        if (finish && margin < 100) throw new Error("Победитель должен опережать второе место минимум на 100 баллов. Запусти дополнительный тур.");
        if (finish) {
          const clearWinner = await db.from("ubm_entries").update({ status: "finalist", updated_at: new Date().toISOString() })
            .in("status", ["winner", "finalist"]);
          if (clearWinner.error) throw new Error("Не удалось обновить статус победителя.");
          const winner = await db.from("ubm_entries").update({ status: "winner", updated_at: new Date().toISOString() })
            .eq("id", standings[0].id);
          if (winner.error) throw new Error("Не удалось назначить победителя.");
        }
        const updated = await db.from("ubm_settings").update({
          results_published: true, stage: finish ? "completed" : "results",
          updated_by: profile.id, updated_at: new Date().toISOString()
        }).eq("singleton", true);
        if (updated.error) throw new Error("Не удалось опубликовать результаты: " + updated.error.message);
        await writeAudit(finish ? "ubm_winner_published" : "ubm_results_published", "ubm_selection", undefined, {
          round: settings.current_round, winner_id: finish ? standings[0].id : null, margin
        });
        return json({ ok: true, finished: finish, standings, margin });
      }

      case "me":
        return json({ profile, isAdmin });

      case "public_state": {
        await expireCountryReservations();
        const seasonResult = await db.from("seasons").select("*").not("status", "eq", "archived").order("season_number", { ascending: false }).limit(1).maybeSingle();
        if (seasonResult.error) throw new Error(seasonResult.error.message);
        const season = seasonResult.data;
        if (!season) return json({ profile, isAdmin, season: null, submissions: [], countries: [], reservedCountryCodes: [], ownSubmissionId: null, juryResults: null, televoteResults: null, overallResults: null, countryReservation: null, temporaryCountryReservation: null, juryEligible: false, hasTelevoted: false });
        const [juryRole, ownTelevoteBallot] = await Promise.all([
          db.from("season_jury").select("user_id,submission_id").eq("season_id", season.id).eq("user_id", profile.id).is("revoked_at", null).maybeSingle(),
          db.from("televote_ballots").select("id").eq("season_id", season.id).eq("voter_id", profile.id).maybeSingle(),
        ]);
        if (juryRole.error || ownTelevoteBallot.error) throw new Error("Не удалось проверить ваши права и предыдущие голоса.");
        const hasTelevoted = Boolean(ownTelevoteBallot.data);
        // An open televote must always expose the approved ballot options to voters.
        const canSeeParticipants = isAdmin || season.participant_list_published || Boolean(juryRole.data) || (season.status === "televoting" && season.televote_open);
        let submissions: Record<string, unknown>[] = [];
        if (canSeeParticipants) {
          const result = await db.from("submissions")
            .select("id,country_code,artist,song_title,performance_url,recap_storage_path,performer_photo_storage_path,performance_order,status")
            .eq("season_id", season.id).eq("status", "approved").order(season.draw_published || isAdmin ? "performance_order" : "created_at", { ascending: true, nullsFirst: false });
          if (result.error) throw new Error(result.error.message);
          submissions = result.data || [];
        }
        const ownSubmissionResult = await db.from("submissions").select("id").eq("season_id",season.id).eq("user_id",profile.id).eq("status","approved").maybeSingle();
        if (ownSubmissionResult.error) throw new Error(ownSubmissionResult.error.message);
        const ownSubmissionId = juryRole.data?.submission_id || ownSubmissionResult.data?.id || null;
        let publicLogoUrl: string | null = season.logo_url || null;
        if (typeof publicLogoUrl === "string" && publicLogoUrl.startsWith("storage:")) {
          const logo = await db.storage.from(BUCKET).createSignedUrl(publicLogoUrl.slice("storage:".length), 3600);
          publicLogoUrl = logo.data?.signedUrl || null;
        }
        const publicSeason = {
          id: season.id, season_number: season.season_number, title: season.title, logo_url: publicLogoUrl,
          description: season.description, status: season.status, registration_opens_at: season.registration_opens_at,
          registration_closes_at: season.registration_closes_at, jury_deadline: season.jury_deadline, contest_at: season.contest_at,
          participant_list_published: season.participant_list_published, draw_published: season.draw_published,
          jury_voting_open: season.jury_voting_open && Boolean(juryRole.data), jury_results_published: season.jury_results_published,
          televote_open: season.televote_open, televote_results_published: season.televote_results_published,
          overall_results_published: season.overall_results_published,
          twitch_published: Boolean(season.twitch_published),
          recording_url: null as string | null,
          twitch_url: season.twitch_published ? season.twitch_url : null,
        };
        const adjustmentResult = await db.from("submissions").select("id,televote_adjustment").eq("season_id", season.id);
        if (adjustmentResult.error) throw new Error("Не удалось загрузить корректировки телеголосования: " + adjustmentResult.error.message);
        const televoteAdjustments = new Map((adjustmentResult.data || []).map((row: any) => [String(row.id), Number(row.televote_adjustment || 0)]));
        const totals = async (table: "jury_votes" | "televote_points") => {
          if (table === "jury_votes") {
            const { data, error } = await db.from("jury_votes").select("target_submission_id,points").eq("season_id", season.id);
            if (error) throw new Error(error.message);
            return data || [];
          }
          const { data: ballots, error: ballotError } = await db.from("televote_ballots").select("id").eq("season_id", season.id);
          if (ballotError) throw new Error(ballotError.message);
          if (!ballots?.length) return [];
          const { data, error } = await db.from("televote_points").select("target_submission_id,points").in("ballot_id", ballots.map(b => b.id));
          if (error) throw new Error(error.message);
          return data || [];
        };
        const aggregate = (rows: Array<{target_submission_id:string;points:number}>, applyTelevoteAdjustment = false) => {
          const map = new Map<string, number>();
          rows.forEach(row => map.set(row.target_submission_id, (map.get(row.target_submission_id) || 0) + row.points));
          return submissions.map(s => ({ submission_id: String(s.id), points: (map.get(String(s.id)) || 0) + (applyTelevoteAdjustment ? (televoteAdjustments.get(String(s.id)) || 0) : 0) })).sort((a,b) => b.points - a.points);
        };
        let juryResults = null, televoteResults = null, overallResults = null;
        if (season.jury_results_published) juryResults = aggregate(await totals("jury_votes"));
        if (season.televote_results_published) televoteResults = aggregate(await totals("televote_points"), true);
        if (season.overall_results_published) {
          const jury = aggregate(await totals("jury_votes"));
          const televote = aggregate(await totals("televote_points"), true);
          const sum = new Map<string, number>();
          [...jury, ...televote].forEach((row: { submission_id: string; points: number }) => sum.set(String(row.submission_id), (sum.get(String(row.submission_id)) || 0) + row.points));
          overallResults = [...sum.entries()].map(([submission_id, points]) => ({ submission_id, points })).sort((a,b) => b.points - a.points);
        }
        const [reservedResult, reservationHoldsResult, temporaryHoldsResult] = await Promise.all([
          db.from("submissions").select("country_code").eq("season_id", season.id).in("status", ["pending","approved"]),
          db.from("season_country_reservations").select("user_id,country_code,source_season_id,expires_at")
            .eq("target_season_id", season.id).eq("status", "reserved"),
          db.from("season_country_temporary_reservations").select("id,user_id,country_code,expires_at")
            .eq("season_id", season.id).eq("status", "reserved").gt("expires_at", new Date().toISOString())
        ]);
        if (reservedResult.error || reservationHoldsResult.error || temporaryHoldsResult.error) {
          throw new Error("Не удалось загрузить занятые страны.");
        }
        const reservedCountrySet = new Set((reservedResult.data || []).map(row => row.country_code));
        let countryReservation: any = null;
        let temporaryCountryReservation: any = null;
        for (const hold of reservationHoldsResult.data || []) {
          if (hold.user_id === profile.id) {
            countryReservation = {
              country_code: hold.country_code,
              source_season_id: hold.source_season_id,
              target_season_id: season.id,
              expires_at: hold.expires_at,
              status: "reserved"
            };
          } else {
            reservedCountrySet.add(hold.country_code);
          }
        }
        for (const hold of temporaryHoldsResult.data || []) {
          if (hold.user_id === profile.id) {
            temporaryCountryReservation = {
              id: hold.id,
              country_code: hold.country_code,
              season_id: season.id,
              expires_at: hold.expires_at,
              status: "reserved"
            };
          } else {
            reservedCountrySet.add(hold.country_code);
          }
        }
        const reservedCountryCodes = [...reservedCountrySet];
        const countriesResult = await db.from("countries").select("code,name,flag_path").eq("enabled", true).order("name");
        if (countriesResult.error) throw new Error(countriesResult.error.message);
        if (season.recording_published && season.recording_storage_path) {
          const recording = await db.storage.from(BUCKET).createSignedUrl(season.recording_storage_path, 3600);
          publicSeason.recording_url = recording.data?.signedUrl || null;
        }
        const submissionsWithUrls = await Promise.all(submissions.map(async (row) => {
          const path = typeof row.recap_storage_path === "string" ? row.recap_storage_path : "";
          const photoPath = typeof row.performer_photo_storage_path === "string" ? row.performer_photo_storage_path : "";
          const publicOrder = isAdmin || season.draw_published;
          const safeRow = { ...row, performance_order: publicOrder ? row.performance_order : null };
          let performer_photo_url: string | null = null;
          if (photoPath) {
            const signedPhoto = await db.storage.from(BUCKET).createSignedUrl(photoPath, 3600);
            if (signedPhoto.error) console.error("Could not sign performer photo URL:", row.id, signedPhoto.error);
            performer_photo_url = signedPhoto.data?.signedUrl || null;
          }
          // Reacquire recap URLs only when clicked; photo previews receive short-lived signed links.
          return { ...safeRow, recap_url: null, performer_photo_url };
        }));
        return json({ profile, isAdmin, season: publicSeason, submissions: submissionsWithUrls, countries: countriesResult.data || [], reservedCountryCodes, countryReservation, temporaryCountryReservation, ownSubmissionId, juryResults, televoteResults, overallResults, juryEligible: Boolean(juryRole.data), hasTelevoted });
      }

      case "submit_application": {
        if (!form) throw new Error("Для заявки нужен multipart/form-data с файлом рекапа.");
        const seasonId = String(body.seasonId || "");
        const countryCode = String(body.countryCode || "");
        const artist = String(body.artist || "").trim();
        const songTitle = String(body.songTitle || "").trim();
        const performanceUrl = String(body.performanceUrl || "").trim();
        const recap = form.get("recap");
        const performerPhoto = form.get("performerPhoto");
        if (!(recap instanceof File) || !recap.size) throw new Error("Прикрепите рекап. Ограничения по длительности нет; размер файла — до 50 МБ.");
        if (!(performerPhoto instanceof File)) throw new Error("Прикрепите фото представителя.");
        if (!performerPhoto.size || performerPhoto.size > 10 * 1024 * 1024) throw new Error("Фото представителя должно быть не пустым и не превышать 10 МБ.");
        const photoTypes: Record<string, string> = { "image/jpeg": "jpg", "image/png": "png", "image/webp": "webp" };
        const photoExtension = photoTypes[performerPhoto.type];
        if (!photoExtension) throw new Error("Для фото поддерживаются JPG, PNG и WebP.");
        if (!seasonId || !countryCode || !artist || !songTitle || !/^https?:\/\//i.test(performanceUrl)) throw new Error("Проверьте все поля заявки.");
        const season = await seasonById(seasonId);
        const now = Date.now();
        if (season.status !== "registration" || !season.registration_opens_at || !season.registration_closes_at ||
            now < Date.parse(season.registration_opens_at) || now > Date.parse(season.registration_closes_at)) {
          throw new Error("Регистрация сейчас закрыта.");
        }
        await expireCountryReservations();
        const [country, userReservationResult, countryHoldResult, temporaryUserHoldResult, temporaryCountryHoldResult] = await Promise.all([
          db.from("countries").select("code").eq("code", countryCode).eq("enabled", true).maybeSingle(),
          db.from("season_country_reservations").select("id,country_code,target_season_id,expires_at")
            .eq("user_id", profile.id).eq("status", "reserved").maybeSingle(),
          db.from("season_country_reservations").select("user_id,target_season_id")
            .eq("country_code", countryCode).eq("status", "reserved").maybeSingle(),
          db.from("season_country_temporary_reservations").select("id,country_code,expires_at")
            .eq("season_id", seasonId).eq("user_id", profile.id).eq("status", "reserved")
            .gt("expires_at", new Date(now).toISOString()).maybeSingle(),
          db.from("season_country_temporary_reservations").select("user_id,expires_at")
            .eq("season_id", seasonId).eq("country_code", countryCode).eq("status", "reserved")
            .gt("expires_at", new Date(now).toISOString()).maybeSingle()
        ]);
        if (!country.data) throw new Error("Страна не найдена или недоступна.");
        if (userReservationResult.error || countryHoldResult.error ||
            temporaryUserHoldResult.error || temporaryCountryHoldResult.error) {
          throw new Error("Не удалось проверить резервацию страны.");
        }
        const userReservation = userReservationResult.data || null;
        if (userReservation && userReservation.target_season_id !== seasonId) {
          throw new Error("У вас есть резервация страны для другого сезона. Сначала используйте её или дождитесь освобождения.");
        }
        if (userReservation && userReservation.country_code !== countryCode) {
          throw new Error("Вы зарезервировали другую страну. Заявку нужно отправить именно с ней.");
        }
        if (userReservation?.expires_at && now >= Date.parse(userReservation.expires_at)) {
          throw new Error("Срок резервации истёк: заявку нужно было отправить не позднее чем за 24 часа до окончания регистрации.");
        }
        if (countryHoldResult.data &&
            (countryHoldResult.data.user_id !== profile.id || countryHoldResult.data.target_season_id !== seasonId)) {
          throw new Error("Эта страна зарезервирована другим участником.");
        }
        const temporaryUserHold = temporaryUserHoldResult.data || null;
        const temporaryCountryHold = temporaryCountryHoldResult.data || null;
        if (temporaryUserHold && temporaryUserHold.country_code !== countryCode) {
          throw new Error("У вас забронирована другая страна. Выберите её или отмените бронь в текстовом боте.");
        }
        if (temporaryCountryHold && temporaryCountryHold.user_id !== profile.id) {
          throw new Error("Эта страна забронирована другим участником на 3 часа.");
        }

        const activeSongs = await db.from("submissions").select("song_title")
          .eq("season_id", seasonId).in("status", ["pending", "approved"]);
        if (activeSongs.error) throw new Error("Не удалось проверить, свободна ли песня. Попробуй ещё раз.");
        const duplicateSong = (activeSongs.data || []).find((row: any) =>
          normalizeSongKey(row.song_title) === normalizeSongKey(songTitle)
        );
        if (duplicateSong) throw new Error("Эта песня уже выбрана другой страной. Выбери другую композицию.");

        const path = `recaps/${seasonId}/${crypto.randomUUID()}-${recap.name.replace(/[^a-zA-Z0-9._-]/g, "_").slice(-80)}`;
        const photoPath = `performer-photos/${seasonId}/${crypto.randomUUID()}.${photoExtension}`;
        await uploadFile(recap, path);
        const photoUpload = await db.storage.from(BUCKET).upload(photoPath, performerPhoto, { contentType: performerPhoto.type, upsert: false });
        if (photoUpload.error) {
          await db.storage.from(BUCKET).remove([path]);
          throw new Error("Не удалось сохранить фото представителя: " + photoUpload.error.message);
        }
        const result = await db.from("submissions").insert({
          season_id: seasonId, user_id: profile.id, country_code: countryCode, artist, song_title: songTitle,
          performance_url: performanceUrl, recap_storage_path: path, performer_photo_storage_path: photoPath, status: "pending",
        }).select("id,status").single();
        if (result.error) {
          await db.storage.from(BUCKET).remove([path, photoPath]);
          if (result.error.code === "23505" && String(result.error.message || "").includes("submissions_unique_active_song_per_season")) {
            throw new Error("Эта песня уже выбрана другой страной. Выбери другую композицию.");
          }
          if (result.error.code === "23505") throw new Error("Эта страна или ваш аккаунт уже заняты заявкой в текущем сезоне.");
          throw new Error("Не удалось сохранить заявку: " + result.error.message);
        }
        if (userReservation) {
          const fulfilled = await db.from("season_country_reservations")
            .update({ status: "submitted", submission_id: result.data.id, updated_at: new Date().toISOString() })
            .eq("id", userReservation.id).eq("status", "reserved");
          if (fulfilled.error) console.error("Application saved but reservation could not be marked fulfilled:", fulfilled.error);
        }
        await writeAudit("submission_created", "submission", result.data.id, {
          season_id: seasonId, country_code: countryCode,
          used_country_reservation: Boolean(userReservation),
          used_temporary_country_reservation: Boolean(temporaryUserHold)
        });
        try { await saveSpringVisionArchiveSnapshot(db, seasonId); }
        catch (archiveError) { console.error("Application saved, but archive snapshot refresh failed:", result.data.id, archiveError); }
        return json({ ok: true, submission: result.data, message: "Заявка отправлена на модерацию." });
      }

      case "my_country_reservations": {
        await expireCountryReservations();

        const activeResult = await db.from("season_country_reservations")
          .select("id,source_season_id,target_season_id,country_code,status,expires_at,submission_id,created_at")
          .eq("user_id", profile.id).eq("status", "reserved").maybeSingle();
        if (activeResult.error) throw new Error(activeResult.error.message);

        let reservation: any = activeResult.data || null;
        if (reservation) {
          const [sourceResult, targetResult, countryResult] = await Promise.all([
            db.from("seasons").select("id,season_number,title,status").eq("id", reservation.source_season_id).maybeSingle(),
            reservation.target_season_id
              ? db.from("seasons").select("id,season_number,title,status,registration_closes_at").eq("id", reservation.target_season_id).maybeSingle()
              : Promise.resolve({ data: null, error: null }),
            db.from("countries").select("name").eq("code", reservation.country_code).maybeSingle()
          ]);
          if (sourceResult.error || targetResult.error || countryResult.error) throw new Error("Не удалось загрузить сведения о резервации.");
          reservation = {
            ...reservation,
            country_name: countryResult.data?.name || reservation.country_code.toUpperCase(),
            sourceSeason: sourceResult.data || null,
            targetSeason: targetResult.data || null
          };
        }

        const finishedResult = await db.from("seasons")
          .select("id,season_number,title").eq("status", "finished")
          .order("season_number", { ascending: false });
        if (finishedResult.error) throw new Error(finishedResult.error.message);

        let eligibleSeason: any = null;
        const finishedSeasons = finishedResult.data || [];
        if (finishedSeasons.length) {
          const latestFinishedSeason = finishedSeasons[0];
          const juryResult = await db.from("season_jury")
            .select("season_id,submission_id").eq("user_id", profile.id)
            .eq("season_id", latestFinishedSeason.id).is("revoked_at", null).maybeSingle();
          if (juryResult.error) throw new Error("Не удалось проверить участие в жюри: " + juryResult.error.message);

          const membership = juryResult.data || null;
          if (membership) {
            const source = finishedSeasons.find((row: any) => row.id === membership.season_id);
            let entrantResult = membership.submission_id
              ? await db.from("submissions").select("id,user_id,country_code")
                  .eq("id", membership.submission_id).eq("season_id", membership.season_id).maybeSingle()
              : await db.from("submissions").select("id,user_id,country_code")
                  .eq("season_id", membership.season_id).eq("user_id", profile.id).eq("status", "approved").maybeSingle();
            if (entrantResult.error) throw new Error("Не удалось определить страну участника жюри.");
            const entrant = entrantResult.data;
            if (source && entrant && entrant.user_id === profile.id) {
              const [countryResult, existingResult, targetResult] = await Promise.all([
                db.from("countries").select("name").eq("code", entrant.country_code).maybeSingle(),
                db.from("season_country_reservations").select("id,status,target_season_id,expires_at,submission_id")
                  .eq("source_season_id", source.id).eq("user_id", profile.id).maybeSingle(),
                db.from("seasons").select("id,season_number,title,status,registration_closes_at")
                  .gt("season_number", source.season_number).order("season_number", { ascending: true }).limit(1).maybeSingle()
              ]);
              if (countryResult.error || existingResult.error || targetResult.error) throw new Error("Не удалось подготовить право резервации.");
              const targetSeason = targetResult.data || null;
              let blockedReason = "";
              if (reservation) blockedReason = "У вас уже есть действующая резервация.";
              else if (existingResult.data?.status === "submitted") blockedReason = "Вы уже использовали это право, отправив заявку.";
              else if (existingResult.data) blockedReason = "Право резервации для этого завершённого сезона уже использовано.";
              else if (targetSeason && !["draft", "registration"].includes(targetSeason.status)) blockedReason = "Регистрация следующего сезона уже завершена.";
              else if (targetSeason?.registration_closes_at &&
                Date.now() >= Date.parse(targetSeason.registration_closes_at) - 24 * 60 * 60 * 1000) {
                blockedReason = "До окончания регистрации осталось менее 24 часов. Резервация уже закрыта.";
              }

              if (!blockedReason && targetSeason) {
                const [takenResult, heldResult] = await Promise.all([
                  db.from("submissions").select("id").eq("season_id", targetSeason.id)
                    .eq("country_code", entrant.country_code).in("status", ["pending", "approved"]).maybeSingle(),
                  db.from("season_country_reservations").select("id,user_id").eq("country_code", entrant.country_code)
                    .eq("status", "reserved").maybeSingle()
                ]);
                if (takenResult.error || heldResult.error) throw new Error("Не удалось проверить доступность страны.");
                if (takenResult.data) blockedReason = "Эта страна уже занята заявкой в следующем сезоне.";
                else if (heldResult.data && heldResult.data.user_id !== profile.id) blockedReason = "Эта страна уже зарезервирована другим участником.";
              } else if (!blockedReason) {
                const heldResult = await db.from("season_country_reservations").select("id,user_id")
                  .eq("country_code", entrant.country_code).eq("status", "reserved").maybeSingle();
                if (heldResult.error) throw new Error(heldResult.error.message);
                if (heldResult.data && heldResult.data.user_id !== profile.id) blockedReason = "Эта страна уже зарезервирована другим участником.";
              }

              eligibleSeason = {
                id: source.id,
                season_number: source.season_number,
                title: source.title,
                country_code: entrant.country_code,
                country_name: countryResult.data?.name || entrant.country_code.toUpperCase(),
                targetSeason,
                existingReservation: existingResult.data || null,
                canReserve: !blockedReason,
                blockedReason
              };
            }
          }
        }
        return json({ reservation, eligibleSeason });
      }

      case "reserve_country": {
        await expireCountryReservations();
        const sourceSeasonId = String(body.sourceSeasonId || "");
        if (!sourceSeasonId) throw new Error("Не указан завершённый сезон.");

        const source = await seasonById(sourceSeasonId);
        if (source.status !== "finished") throw new Error("Резервация доступна только после завершения сезона.");
        const latestFinishedResult = await db.from("seasons").select("id")
          .eq("status", "finished").order("season_number", { ascending: false }).limit(1).maybeSingle();
        if (latestFinishedResult.error) throw new Error("Не удалось проверить последний завершённый сезон.");
        if (!latestFinishedResult.data || latestFinishedResult.data.id !== sourceSeasonId) {
          throw new Error("Право резервации действует только для последнего завершённого сезона.");
        }

        const juryResult = await db.from("season_jury").select("submission_id")
          .eq("season_id", sourceSeasonId).eq("user_id", profile.id).is("revoked_at", null).maybeSingle();
        if (juryResult.error || !juryResult.data) throw new Error("Вы не состояли в жюри этого завершённого сезона.");

        const entrantResult = juryResult.data.submission_id
          ? await db.from("submissions").select("id,user_id,country_code")
              .eq("id", juryResult.data.submission_id).eq("season_id", sourceSeasonId).maybeSingle()
          : await db.from("submissions").select("id,user_id,country_code")
              .eq("season_id", sourceSeasonId).eq("user_id", profile.id).eq("status", "approved").maybeSingle();
        if (entrantResult.error || !entrantResult.data || entrantResult.data.user_id !== profile.id) {
          throw new Error("Не удалось подтвердить вашу страну в завершённом сезоне.");
        }
        const countryCode = entrantResult.data.country_code;

        const [activeResult, existingResult, targetResult] = await Promise.all([
          db.from("season_country_reservations").select("id").eq("user_id", profile.id).eq("status", "reserved").maybeSingle(),
          db.from("season_country_reservations").select("id,status").eq("source_season_id", sourceSeasonId)
            .eq("user_id", profile.id).maybeSingle(),
          db.from("seasons").select("id,season_number,title,status,registration_closes_at")
            .gt("season_number", source.season_number).order("season_number", { ascending: true }).limit(1).maybeSingle()
        ]);
        if (activeResult.error || existingResult.error || targetResult.error) throw new Error("Не удалось проверить доступность резервации.");
        if (activeResult.data) throw new Error("У вас уже есть действующая резервация страны.");
        if (existingResult.data) throw new Error("Право резервации для этого завершённого сезона уже использовано.");

        const targetSeason = targetResult.data || null;
        if (targetSeason && !["draft", "registration"].includes(targetSeason.status)) {
          throw new Error("Регистрация следующего сезона уже завершена.");
        }
        let expiresAt: string | null = null;
        if (targetSeason?.registration_closes_at) {
          const cutoff = Date.parse(targetSeason.registration_closes_at) - 24 * 60 * 60 * 1000;
          if (Date.now() >= cutoff) throw new Error("До окончания регистрации осталось менее 24 часов. Зарезервировать страну уже нельзя.");
          expiresAt = new Date(cutoff).toISOString();
        }

        if (targetSeason) {
          const takenResult = await db.from("submissions").select("id").eq("season_id", targetSeason.id)
            .eq("country_code", countryCode).in("status", ["pending", "approved"]).maybeSingle();
          if (takenResult.error) throw new Error(takenResult.error.message);
          if (takenResult.data) throw new Error("Эта страна уже занята заявкой в следующем сезоне.");
        }
        const heldResult = await db.from("season_country_reservations").select("id,user_id")
          .eq("country_code", countryCode).eq("status", "reserved").maybeSingle();
        if (heldResult.error) throw new Error(heldResult.error.message);
        if (heldResult.data) throw new Error("Эта страна уже зарезервирована другим участником.");

        const inserted = await db.from("season_country_reservations").insert({
          source_season_id: sourceSeasonId,
          target_season_id: targetSeason?.id || null,
          user_id: profile.id,
          country_code: countryCode,
          status: "reserved",
          expires_at: expiresAt
        }).select("id,source_season_id,target_season_id,user_id,country_code,status,expires_at,created_at").single();
        if (inserted.error) {
          if (inserted.error.code === "23505") throw new Error("Эта страна или ваше право уже зарезервированы.");
          throw new Error("Не удалось сохранить резервацию: " + inserted.error.message);
        }
        await writeAudit("country_reservation_created", "country_reservation", inserted.data.id, {
          source_season_id: sourceSeasonId,
          target_season_id: targetSeason?.id || null,
          country_code: countryCode
        });
        return json({ ok: true, reservation: inserted.data, targetSeason });
      }


      case "public_archive": {
        const result = await db.from("springvision_archive_seasons")
          .select("season_number,season_title,entries")
          .eq("is_public", true)
          .order("season_number", { ascending: true });
        if (result.error) throw new Error("Не удалось загрузить архив SpringVision.");
        const archives = (result.data || []).map((season: any) => ({
          season_number: season.season_number,
          season_title: season.season_title,
          entries: (Array.isArray(season.entries) ? season.entries : [])
            .filter((entry: any) => Number.isInteger(entry.placement) && entry.placement > 0)
            .sort((a: any, b: any) => a.placement - b.placement),
        }));
        return json({ archives });
      }

      case "admin_archive_list": {
        requireAdmin();
        const result = await db.from("springvision_archive_seasons")
          .select("source_season_id,season_number,season_title,is_public,archived_at,updated_at,entries")
          .order("season_number", { ascending: false });
        if (result.error) throw new Error("Не удалось загрузить служебный архив: " + result.error.message);
        return json({ archives: result.data || [] });
      }

      case "admin_archive_save": {
        requireAdmin();
        const seasonId = String(body.seasonId || "");
        if (!seasonId) throw new Error("Не выбран сезон для архива.");
        const archived = await saveSpringVisionArchiveSnapshot(db, seasonId);
        await writeAudit("season_archive_saved", "season", seasonId, {
          season_number: archived.season_number,
          entries: Array.isArray(archived.entries) ? archived.entries.length : 0,
          public: archived.is_public,
        });
        return json({ ok: true, archive: archived });
      }

      case "my_submissions": {
        const result = await db.from("submissions").select("id,season_id,country_code,artist,song_title,status,moderation_comment,created_at,seasons(title,season_number)")
          .eq("user_id", profile.id).order("created_at", { ascending: false });
        if (result.error) throw new Error(result.error.message);
        return json({ submissions: result.data || [] });
      }

      case "admin_list_seasons": {
        requireAdmin();
        const result = await db.from("seasons").select("*").order("season_number", { ascending: false });
        if (result.error) throw new Error(result.error.message);
        const seasons = await Promise.all((result.data || []).map(async (season: any) => {
          let logoUrl: string | null = season.logo_url || null;
          if (typeof logoUrl === "string" && logoUrl.startsWith("storage:")) {
            const signed = await db.storage.from(BUCKET).createSignedUrl(logoUrl.slice("storage:".length), 3600);
            logoUrl = signed.data?.signedUrl || null;
            if (signed.error) console.error("Could not sign season cover URL:", season.id, signed.error);
          }
          return { ...season, logo_url: logoUrl };
        }));
        return json({ seasons });
      }

      case "admin_vote_status": {
        requireAdmin();
        const seasonId = String(body.seasonId || "");
        if (!seasonId) throw new Error("Не указан сезон.");
        const [juryResult, votesResult, ballotsResult] = await Promise.all([
          db.from("season_jury").select("user_id,submission_id").eq("season_id", seasonId).is("revoked_at", null),
          db.from("jury_votes").select("juror_id,created_at,is_random_fallback").eq("season_id", seasonId),
          db.from("televote_ballots").select("id").eq("season_id", seasonId),
        ]);
        if (juryResult.error) throw new Error("Не удалось получить список жюри: " + juryResult.error.message);
        if (votesResult.error) throw new Error("Не удалось получить голоса жюри: " + votesResult.error.message);
        if (ballotsResult.error) throw new Error("Не удалось получить число телеголосов: " + ballotsResult.error.message);
        const submissionIds = [...new Set((juryResult.data || []).map((row: any) => row.submission_id).filter(Boolean))];
        let submissionsById = new Map<string, any>();
        if (submissionIds.length) {
          const submissionsResult = await db.from("submissions").select("id,country_code,countries(name)").in("id", submissionIds);
          if (submissionsResult.error) throw new Error("Не удалось получить страны жюри: " + submissionsResult.error.message);
          submissionsById = new Map((submissionsResult.data || []).map((row: any) => [String(row.id), row]));
        }
        const votesByJuror = new Map<string, { manualAt: string | null; autoAssigned: boolean }>();
        for (const vote of votesResult.data || []) {
          const key = String(vote.juror_id);
          const current = votesByJuror.get(key) || { manualAt: null, autoAssigned: false };
          if (vote.is_random_fallback) current.autoAssigned = true;
          else if (!current.manualAt || String(vote.created_at) > current.manualAt) current.manualAt = String(vote.created_at);
          votesByJuror.set(key, current);
        }
        const juryCountries = (juryResult.data || []).map((row: any) => {
          const submission = row.submission_id ? submissionsById.get(String(row.submission_id)) : null;
          const country = Array.isArray(submission?.countries) ? submission.countries[0] : submission?.countries;
          const vote = votesByJuror.get(String(row.user_id));
          return {
            country_name: country?.name || submission?.country_code?.toUpperCase() || "Участник",
            voted: Boolean(vote?.manualAt),
            autoAssigned: Boolean(vote?.autoAssigned),
            voted_at: vote?.manualAt || null,
          };
        });
        return json({
          juryVoted: juryCountries.filter((row: any) => row.voted).length,
          juryTotal: juryCountries.length,
          juryCountries,
          televoteCount: (ballotsResult.data || []).length,
        });
      }

      case "admin_results": {
        requireAdmin();
        const seasonId = String(body.seasonId || "");
        if (!seasonId) throw new Error("Не указан сезон.");

        const [seasonResult, submissionsResult, juryResult, juryVotesResult, ballotsResult] = await Promise.all([
          db.from("seasons").select("id,season_number,title,status,jury_voting_open,televote_open").eq("id", seasonId).maybeSingle(),
          db.from("submissions").select("id,user_id,country_code,artist,song_title,status,televote_adjustment,countries(name)")
            .eq("season_id", seasonId).order("country_code"),
          db.from("season_jury").select("user_id,submission_id").eq("season_id", seasonId),
          db.from("jury_votes").select("juror_id,target_submission_id,points,is_random_fallback,created_at").eq("season_id", seasonId),
          db.from("televote_ballots").select("id").eq("season_id", seasonId),
        ]);
        if (seasonResult.error || !seasonResult.data) throw new Error("Сезон не найден.");
        if (submissionsResult.error) throw new Error("Не удалось получить участников: " + submissionsResult.error.message);
        if (juryResult.error) throw new Error("Не удалось получить список жюри: " + juryResult.error.message);
        if (juryVotesResult.error) throw new Error("Не удалось получить оценки жюри: " + juryVotesResult.error.message);
        if (ballotsResult.error) throw new Error("Не удалось получить телеголосования: " + ballotsResult.error.message);

        const season = seasonResult.data;
        const allSubmissions = submissionsResult.data || [];
        const participants = allSubmissions.filter((row: any) => row.status === "approved");
        const submissionsById = new Map(allSubmissions.map((row: any) => [String(row.id), row]));
        const submissionsByUser = new Map(allSubmissions.map((row: any) => [String(row.user_id), row]));
        const juryAssignments = juryResult.data || [];
        const jurorSources = new Map<string, { code: string; name: string }>();
        const matrixByCountry = new Map<string, any>();

        for (const assignment of juryAssignments) {
          const submission = (assignment.submission_id ? submissionsById.get(String(assignment.submission_id)) : null)
            || submissionsByUser.get(String(assignment.user_id));
          const relation = Array.isArray(submission?.countries) ? submission.countries[0] : submission?.countries;
          const code = submission?.country_code || "__unknown__";
          const name = relation?.name || (code === "__unknown__" ? "Страна не определена" : code.toUpperCase());
          jurorSources.set(String(assignment.user_id), { code, name });
          if (!matrixByCountry.has(code)) {
            matrixByCountry.set(code, {
              country_code: code, country_name: name, expected_jurors: 0, voted_jurors: 0,
              automatic_jurors: 0, points: {}, automatic_targets: [],
            });
          }
          matrixByCountry.get(code).expected_jurors++;
        }

        const juryTotals = new Map<string, number>();
        const jurorsWithVotes = new Set<string>();
        const automaticJurors = new Set<string>();
        for (const vote of juryVotesResult.data || []) {
          const jurorId = String(vote.juror_id);
          const source = jurorSources.get(jurorId) || { code: "__unknown__", name: "Страна не определена" };
          if (!matrixByCountry.has(source.code)) {
            matrixByCountry.set(source.code, {
              country_code: source.code, country_name: source.name, expected_jurors: 0,
              voted_jurors: 0, automatic_jurors: 0, points: {}, automatic_targets: [],
            });
          }
          const matrixRow = matrixByCountry.get(source.code);
          const targetId = String(vote.target_submission_id);
          matrixRow.points[targetId] = (Number(matrixRow.points[targetId]) || 0) + Number(vote.points || 0);
          if (vote.is_random_fallback) {
            if (!matrixRow.automatic_targets.includes(targetId)) matrixRow.automatic_targets.push(targetId);
            automaticJurors.add(jurorId);
          }
          jurorsWithVotes.add(jurorId);
          juryTotals.set(targetId, (juryTotals.get(targetId) || 0) + Number(vote.points || 0));
        }

        const ballotIds = (ballotsResult.data || []).map((row: any) => row.id);
        let televotePointRows: any[] = [];
        if (ballotIds.length) {
          const televotePointsResult = await db.from("televote_points")
            .select("target_submission_id,points").in("ballot_id", ballotIds);
          if (televotePointsResult.error) throw new Error("Не удалось рассчитать телеголосование: " + televotePointsResult.error.message);
          televotePointRows = televotePointsResult.data || [];
        }
        const televoteTotals = new Map<string, number>();
        for (const vote of televotePointRows) {
          const targetId = String(vote.target_submission_id);
          televoteTotals.set(targetId, (televoteTotals.get(targetId) || 0) + Number(vote.points || 0));
        }

        const countryName = (submission: any) => {
          const relation = Array.isArray(submission.countries) ? submission.countries[0] : submission.countries;
          return relation?.name || submission.country_code.toUpperCase();
        };
        const standings = participants.map((row: any) => {
          const juryPoints = juryTotals.get(String(row.id)) || 0;
          const televotePoints = (televoteTotals.get(String(row.id)) || 0) + Number(row.televote_adjustment || 0);
          return {
            submission_id: String(row.id), country_code: row.country_code, country_name: countryName(row),
            artist: row.artist, song_title: row.song_title,
            jury_points: juryPoints, televote_points: televotePoints, total_points: juryPoints + televotePoints,
          };
        }).sort((a: any, b: any) => b.total_points - a.total_points || a.country_name.localeCompare(b.country_name, "ru"));

        // Keep each country's complete jury ballot, not just its aggregated points by destination.
        const juryBallots = juryAssignments.map((assignment: any) => {
          const jurorId = String(assignment.user_id);
          const sourceSubmission = (assignment.submission_id ? submissionsById.get(String(assignment.submission_id)) : null)
            || submissionsByUser.get(jurorId);
          const sourceCountry = sourceSubmission ? countryName(sourceSubmission) : "Страна не определена";
          const votes = (juryVotesResult.data || [])
            .filter((vote: any) => String(vote.juror_id) === jurorId)
            .map((vote: any) => {
              const target = submissionsById.get(String(vote.target_submission_id));
              return {
                points: Number(vote.points || 0),
                target_submission_id: String(vote.target_submission_id),
                target_country_code: target?.country_code || null,
                target_country_name: target ? countryName(target) : "Участник не найден",
                artist: target?.artist || "",
                song_title: target?.song_title || "",
                is_random_fallback: Boolean(vote.is_random_fallback),
              };
            })
            .sort((a: any, b: any) => b.points - a.points);
          return {
            country_code: sourceSubmission?.country_code || null,
            country_name: sourceCountry,
            voted: votes.length > 0,
            vote_count: votes.length,
            automatic: votes.length > 0 && votes.every((vote: any) => vote.is_random_fallback),
            votes,
          };
        }).sort((a: any, b: any) => a.country_name.localeCompare(b.country_name, "ru"));

        for (const row of matrixByCountry.values()) {
          row.voted_jurors = Math.min(row.expected_jurors, [...jurorsWithVotes].filter(id => jurorSources.get(id)?.code === row.country_code).length);
          row.automatic_jurors = Math.min(row.voted_jurors, [...automaticJurors].filter(id => jurorSources.get(id)?.code === row.country_code).length);
        }

        const juryTotalPoints = [...juryTotals.values()].reduce((sum, points) => sum + points, 0);
        const televoteTotalPoints = [...televoteTotals.values()].reduce((sum, points) => sum + points, 0);
        const finalAvailable = ["finished", "archived"].includes(season.status)
          && !season.jury_voting_open && !season.televote_open;

        return json({
          season: {
            id: season.id, season_number: season.season_number, title: season.title, status: season.status,
            jury_voting_open: season.jury_voting_open, televote_open: season.televote_open,
          },
          finalAvailable,
          jury: {
            assigned: juryAssignments.length, voted: jurorsWithVotes.size,
            automatic: automaticJurors.size, total_points: juryTotalPoints,
          },
          televote: {
            ballots: ballotIds.length, point_rows: televotePointRows.length, total_points: televoteTotalPoints,
          },
          standings,
          jury_ballots: juryBallots,
          jury_matrix: [...matrixByCountry.values()].sort((a, b) => a.country_name.localeCompare(b.country_name, "ru")),
        });
      }

      case "admin_set_role": {
        if (profile.role !== "super_admin") throw new Error("Назначать администраторов может только главный администратор.");
        const telegramId = Number(body.telegramId);
        const role = String(body.role || "");
        if (!Number.isSafeInteger(telegramId) || telegramId < 1 || !["user","admin"].includes(role)) throw new Error("Укажите Telegram ID и роль user/admin.");
        if (telegramId === Number(profile.telegram_id)) throw new Error("Нельзя изменить собственную роль главного администратора.");
        const target = await db.from("profiles").select("id,role").eq("telegram_id",telegramId).maybeSingle();
        if (target.error || !target.data) throw new Error("Пользователь не найден. Он должен хотя бы один раз открыть мини-приложение.");
        if (target.data.role === "super_admin") throw new Error("Роль главного администратора нельзя изменить этим действием.");
        const result = await db.from("profiles").update({role}).eq("id",target.data.id).select("telegram_id,telegram_username,display_name,role").single();
        if (result.error) throw new Error(result.error.message);
        await writeAudit("user_role_changed","profile",target.data.id,{role});
        return json({ profile: result.data });
      }

      case "admin_recap_downloads": {
        requireAdmin();
        const seasonId = String(body.seasonId || "");
        if (!seasonId) throw new Error("Не указан сезон.");
        const result = await db.from("submissions").select("id,country_code,artist,song_title,performance_order,recap_storage_path")
          .eq("season_id",seasonId).eq("status","approved").order("performance_order",{ascending:true,nullsFirst:false});
        if (result.error) throw new Error(result.error.message);
        const recaps = await Promise.all((result.data || []).map(async (row) => {
          if (!row.recap_storage_path) return {...row,recap_url:null};
          const signed = await db.storage.from(BUCKET).createSignedUrl(row.recap_storage_path,3600);
          if (signed.error) throw new Error("Не удалось создать ссылку для " + row.country_code + ": " + signed.error.message);
          return {...row,recap_url:signed.data?.signedUrl || null};
        }));
        return json({ recaps });
      }

      case "recap_download": {
        const submissionId = String(body.submissionId || "");
        const seasonId = String(body.seasonId || "");
        if (!submissionId || !seasonId) throw new Error("Не указана заявка или сезон.");
        const seasonResult = await db.from("seasons").select("id,status,participant_list_published,televote_open")
          .eq("id",seasonId).maybeSingle();
        if (seasonResult.error || !seasonResult.data) throw new Error("Сезон не найден.");
        const juryRole = await db.from("season_jury").select("user_id").eq("season_id",seasonId)
          .eq("user_id",profile.id).is("revoked_at",null).maybeSingle();
        const canSeeParticipants = isAdmin || seasonResult.data.participant_list_published ||
          Boolean(juryRole.data) || (seasonResult.data.status === "televoting" && seasonResult.data.televote_open);
        if (!canSeeParticipants) throw new Error("Рекапы этого сезона пока не опубликованы.");
        const submission = await db.from("submissions").select("recap_storage_path")
          .eq("id",submissionId).eq("season_id",seasonId).eq("status","approved").maybeSingle();
        if (submission.error || !submission.data?.recap_storage_path) throw new Error("Рекап не найден.");
        const signed = await db.storage.from(BUCKET).createSignedUrl(submission.data.recap_storage_path,3600);
        if (signed.error || !signed.data?.signedUrl) throw new Error("Не удалось создать свежую ссылку на рекап: " + (signed.error?.message || "пустой ответ Storage"));
        return json({ recap_url: signed.data.signedUrl });
      }

      case "admin_create_season": {
        requireAdmin();
        const title = String(body.title || "").trim();
        if (!title) throw new Error("Укажите название сезона.");
        const latest = await db.from("seasons").select("season_number").order("season_number", { ascending: false }).limit(1).maybeSingle();
        if (latest.error) throw new Error("Не удалось определить номер нового сезона: " + latest.error.message);
        const seasonNumber = Number(latest.data?.season_number || 0) + 1;
        const result = await db.from("seasons").insert({
          season_number: seasonNumber, title, logo_url: body.logoUrl || null, description: body.description || null,
          registration_opens_at: body.registrationOpensAt || null, registration_closes_at: body.registrationClosesAt || null,
          jury_deadline: body.juryDeadline || null, televote_deadline: body.televoteDeadline || null,
          contest_at: body.contestAt || null, televote_minutes: Number(body.televoteMinutes || 60), created_by: profile.id,
        }).select("*").single();
        if (result.error) {
          if (result.error.code === "23505") throw new Error("Номер сезона уже занят. Обнови список сезонов и повтори создание.");
          throw new Error("Не удалось создать сезон: " + result.error.message);
        }
        await writeAudit("season_created", "season", result.data.id, { season_number: seasonNumber });
        return json({ season: result.data });
      }

      case "admin_list_ubm_entries": {
        requireAdmin();
        const [slotsResult, unifiedResult] = await Promise.all([
          db.from("ubm_delegation_entries")
            .select("id,slot,artist,song_title,performance_url,updated_at")
            .order("slot", { ascending: true }),
          db.from("ubm_entries")
            .select("id,delegation_slot,status,moderation_comment,reviewed_at,recap_storage_path,performer_photo_storage_path")
            .eq("entry_type", "delegation")
        ]);
        if (slotsResult.error || unifiedResult.error) throw new Error("Не удалось загрузить заявки UBM.");
        const mediaEntries = await withUbmMediaUrls(unifiedResult.data || []);
        const moderationBySlot = new Map(mediaEntries.map((entry: any) => [
          Number(entry.delegation_slot), entry
        ]));
        return json({
          entries: (slotsResult.data || []).map((entry: any) => {
            const moderation = moderationBySlot.get(Number(entry.slot));
            return {
              ...entry, status: moderation?.status || "pending",
              moderation_comment: moderation?.moderation_comment || null,
              reviewed_at: moderation?.reviewed_at || null,
              recap_url: moderation?.recap_url || null,
              performer_photo_url: moderation?.performer_photo_url || null
            };
          })
        });
      }
      case "admin_save_ubm_entry": {
        requireAdmin();
        const slot = Number(body.slot);
        const artist = String(body.artist || "").trim();
        const songTitle = String(body.songTitle || "").trim();
        const performanceUrl = String(body.performanceUrl || "").trim();
        if (!Number.isInteger(slot) || slot < 1 || slot > 5) throw new Error("Выберите один из пяти слотов делегации.");
        const settings = await getUbmSettings();
        if (settings.voting_open || settings.stage === "completed" || Number(settings.current_round) > 0) {
          throw new Error("После запуска телеголосования нельзя менять заявки делегации.");
        }
        if (!artist || artist.length > 120) throw new Error("Имя исполнителя должно содержать от 1 до 120 символов.");
        if (!songTitle || songTitle.length > 160) throw new Error("Название песни должно содержать от 1 до 160 символов.");
        if (!performanceUrl || performanceUrl.length > 2048) throw new Error("Укажите ссылку на песню длиной не более 2048 символов.");
        let parsedUrl: URL;
        try { parsedUrl = new URL(performanceUrl); }
        catch { throw new Error("Проверьте ссылку на песню."); }
        if (parsedUrl.protocol !== "https:") throw new Error("Ссылка должна начинаться с https://.");

        const currentResult = await db.from("ubm_entries")
          .select("id,recap_storage_path,performer_photo_storage_path")
          .eq("entry_type", "delegation").eq("delegation_slot", slot).maybeSingle();
        if (currentResult.error) throw new Error("Не удалось проверить вложения заявки делегации.");
        const current = currentResult.data || null;
        const rawRecap = form?.get("recap");
        const rawPhoto = form?.get("performerPhoto");
        if (rawRecap !== undefined && rawRecap !== null && !(rawRecap instanceof File)) throw new Error("Некорректный файл рекапа.");
        if (rawPhoto !== undefined && rawPhoto !== null && !(rawPhoto instanceof File)) throw new Error("Некорректный файл фотографии.");
        const recapFile = rawRecap instanceof File && rawRecap.size ? rawRecap : null;
        const photoFile = rawPhoto instanceof File && rawPhoto.size ? rawPhoto : null;
        const recapTypes: Record<string, string> = { "video/mp4": "mp4", "video/webm": "webm", "video/quicktime": "mov" };
        const photoTypes: Record<string, string> = { "image/jpeg": "jpg", "image/png": "png", "image/webp": "webp" };
        if (recapFile && recapFile.size > 50 * 1024 * 1024) throw new Error("Рекап не должен превышать 50 МБ.");
        if (recapFile && !recapTypes[recapFile.type]) throw new Error("Рекап должен быть в формате MP4, WebM или MOV.");
        if (photoFile && photoFile.size > 10 * 1024 * 1024) throw new Error("Фото исполнителя не должно превышать 10 МБ.");
        if (photoFile && !photoTypes[photoFile.type]) throw new Error("Фото должно быть в формате JPG, PNG или WebP.");
        if (!recapFile && !current?.recap_storage_path) throw new Error("Прикрепите рекап в формате MP4, WebM или MOV.");
        if (!photoFile && !current?.performer_photo_storage_path) throw new Error("Прикрепите фотографию исполнителя.");

        const newPaths: string[] = [];
        let newRecapPath: string | null = null;
        let newPhotoPath: string | null = null;
        let persisted = false;
        try {
          if (recapFile) {
            newRecapPath = "ubm/recaps/delegation/" + slot + "/" + crypto.randomUUID() + "." + recapTypes[recapFile.type];
            const uploaded = await db.storage.from(BUCKET).upload(newRecapPath, recapFile, { contentType: recapFile.type, upsert: false });
            if (uploaded.error) throw new Error("Не удалось загрузить рекап: " + uploaded.error.message);
            newPaths.push(newRecapPath);
          }
          if (photoFile) {
            newPhotoPath = "ubm/performer-photos/delegation/" + slot + "/" + crypto.randomUUID() + "." + photoTypes[photoFile.type];
            const uploaded = await db.storage.from(BUCKET).upload(newPhotoPath, photoFile, { contentType: photoFile.type, upsert: false });
            if (uploaded.error) throw new Error("Не удалось загрузить фотографию исполнителя: " + uploaded.error.message);
            newPaths.push(newPhotoPath);
          }

          const recapPath = newRecapPath || current?.recap_storage_path || null;
          const photoPath = newPhotoPath || current?.performer_photo_storage_path || null;
          const saved = await db.from("ubm_delegation_entries").upsert({
            slot, artist, song_title: songTitle, performance_url: parsedUrl.href,
            created_by: profile.id, updated_at: new Date().toISOString()
          }, { onConflict: "slot" }).select("id,slot,artist,song_title,performance_url,updated_at").single();
          if (saved.error) throw new Error("Не удалось сохранить заявку UBM: " + saved.error.message);
          const unified = await db.from("ubm_entries").upsert({
            id: saved.data.id, entry_type: "delegation", delegation_slot: slot, user_id: null,
            artist, song_title: songTitle, performance_url: parsedUrl.href,
            recap_storage_path: recapPath, performer_photo_storage_path: photoPath,
            status: "pending", moderation_comment: null, reviewed_by: null, reviewed_at: null,
            updated_at: new Date().toISOString()
          }, { onConflict: "id" });
          if (unified.error) throw new Error("Заявка сохранена в списке делегации, но не попала в общий список UBM: " + unified.error.message);
          persisted = true;

          const oldPaths = [
            newRecapPath && current?.recap_storage_path ? current.recap_storage_path : null,
            newPhotoPath && current?.performer_photo_storage_path ? current.performer_photo_storage_path : null
          ].filter(Boolean) as string[];
          if (oldPaths.length) {
            const removed = await db.storage.from(BUCKET).remove(oldPaths);
            if (removed.error) console.error("Could not remove replaced UBM delegation media:", slot, removed.error);
          }
          await writeAudit("ubm_delegation_entry_saved", "ubm_delegation_entry", saved.data.id, {
            slot, artist, song_title: songTitle, recap_attached: Boolean(recapPath), performer_photo_attached: Boolean(photoPath)
          });
          return json({ entry: saved.data });
        } catch (error) {
          if (!persisted && newPaths.length) await db.storage.from(BUCKET).remove(newPaths);
          throw error;
        }
      }

      case "admin_delete_ubm_entry": {
        requireAdmin();
        const slot = Number(body.slot);
        if (!Number.isInteger(slot) || slot < 1 || slot > 5) throw new Error("Некорректный номер заявки.");
        const settings = await getUbmSettings();
        if (Number(settings.current_round) > 0) throw new Error("После запуска телеголосования нельзя удалять заявки делегации.");
        const current = await db.from("ubm_entries")
          .select("id,recap_storage_path,performer_photo_storage_path")
          .eq("entry_type", "delegation").eq("delegation_slot", slot).maybeSingle();
        if (current.error) throw new Error("Не удалось получить вложения заявки перед удалением.");
        const removed = await db.from("ubm_delegation_entries").delete()
          .eq("slot", slot).select("id").maybeSingle();
        if (removed.error) throw new Error("Не удалось удалить заявку UBM: " + removed.error.message);
        if (!removed.data) throw new Error("В этом слоте ещё нет заявки.");
        const unified = await db.from("ubm_entries").delete().eq("id", removed.data.id);
        if (unified.error) throw new Error("Заявка удалена из слота, но не из общего списка: " + unified.error.message);
        const paths = [current.data?.recap_storage_path, current.data?.performer_photo_storage_path].filter(Boolean) as string[];
        if (paths.length) {
          const cleanup = await db.storage.from(BUCKET).remove(paths);
          if (cleanup.error) console.error("Could not clean deleted UBM delegation media:", slot, cleanup.error);
        }
        await writeAudit("ubm_delegation_entry_deleted", "ubm_delegation_entry", removed.data.id, { slot });
        return json({ ok: true, slot });
      }

      case "admin_list_submissions": {
        requireAdmin();
        const seasonId = String(body.seasonId || "");
        if (!seasonId) throw new Error("Не указан сезон.");
        const result = await db.from("submissions").select("*,countries(name,flag_path),profiles!submissions_user_id_fkey(telegram_id,telegram_username,display_name)")
          .eq("season_id", seasonId).order("created_at", { ascending: true });
        if (result.error) throw new Error(result.error.message);
        const submissions = await Promise.all((result.data || []).map(async (row: any) => {
          let performer_photo_url: string | null = null;
          if (row.performer_photo_storage_path) {
            const signed = await db.storage.from(BUCKET).createSignedUrl(row.performer_photo_storage_path, 3600);
            if (signed.error) console.error("Could not sign admin performer photo URL:", row.id, signed.error);
            performer_photo_url = signed.data?.signedUrl || null;
          }
          return { ...row, performer_photo_url };
        }));
        return json({ submissions });
      }

      case "admin_upload_performer_photo": {
        requireAdmin();
        if (!form) throw new Error("Загрузите файл фотографии.");
        const seasonId = String(body.seasonId || "");
        const submissionId = String(body.submissionId || "");
        const file = form.get("file");
        if (!seasonId || !submissionId || !(file instanceof File)) throw new Error("Не указаны сезон, заявка или файл.");
        if (!file.size || file.size > 10 * 1024 * 1024) throw new Error("Фото должно быть не пустым и не превышать 10 МБ.");
        const photoTypes: Record<string, string> = { "image/jpeg": "jpg", "image/png": "png", "image/webp": "webp" };
        const extension = photoTypes[file.type];
        if (!extension) throw new Error("Поддерживаются JPG, PNG и WebP.");
        const current = await db.from("submissions").select("id,season_id,performer_photo_storage_path")
          .eq("id", submissionId).eq("season_id", seasonId).maybeSingle();
        if (current.error || !current.data) throw new Error("Заявка не найдена в выбранном сезоне.");
        const newPath = `performer-photos/${seasonId}/${crypto.randomUUID()}.${extension}`;
        const uploaded = await db.storage.from(BUCKET).upload(newPath, file, { contentType: file.type, upsert: false });
        if (uploaded.error) throw new Error("Не удалось загрузить фотографию: " + uploaded.error.message);
        const updated = await db.from("submissions").update({ performer_photo_storage_path: newPath })
          .eq("id", submissionId).eq("season_id", seasonId).select("id,performer_photo_storage_path").single();
        if (updated.error) {
          await db.storage.from(BUCKET).remove([newPath]);
          throw new Error("Не удалось привязать фотографию к заявке: " + updated.error.message);
        }
        // Keep the previous photo in private Storage so older archive snapshots never lose their media.
        await writeAudit("performer_photo_uploaded", "submission", submissionId, { season_id: seasonId });
        try { await saveSpringVisionArchiveSnapshot(db, seasonId); }
        catch (archiveError) { console.error("Performer photo saved, but archive snapshot refresh failed:", submissionId, archiveError); }
        const signed = await db.storage.from(BUCKET).createSignedUrl(newPath, 3600);
        return json({ ok: true, performer_photo_url: signed.data?.signedUrl || null });
      }

      case "admin_review_submission": {
        requireAdmin();
        const submissionId = String(body.submissionId || "");
        const status = String(body.status || "");
        const comment = String(body.comment || "").trim();
        if (!submissionId || !["approved","rejected"].includes(status)) throw new Error("Некорректное решение модерации.");
        const current = await db.from("submissions").select("id,season_id,user_id,country_code,artist,song_title,status").eq("id", submissionId).maybeSingle();
        if (current.error || !current.data) throw new Error("Заявка не найдена.");
        const update = await db.from("submissions").update({
          status, moderation_comment: status === "rejected" ? comment : null, reviewed_by: profile.id, reviewed_at: new Date().toISOString(),
        }).eq("id", submissionId).select("*").single();
        if (update.error) throw new Error("Не удалось сохранить решение: " + update.error.message);
        if (status === "approved") {
          const role = await db.from("season_jury").upsert({ season_id: current.data.season_id, user_id: current.data.user_id, submission_id: submissionId, revoked_at: null }, { onConflict: "season_id,user_id" });
          if (role.error) throw new Error("Заявка одобрена, но роль жюри не выдана: " + role.error.message);
        }
        const target = await db.from("profiles").select("telegram_id").eq("id", current.data.user_id).maybeSingle();
        if (target.data?.telegram_id) {
          const message = status === "approved"
            ? `Ваша заявка SpringVision на «${current.data.country_code}» одобрена. Вам выдано право жюри на этот сезон.`
            : `Ваша заявка SpringVision отклонена.${comment ? "\nКомментарий: " + comment : ""}`;
          try { await sendTelegram(botToken, Number(target.data.telegram_id), message); } catch { /* The user may not have started the bot. */ }
        }
        await writeAudit("submission_" + status, "submission", submissionId, { comment });
        try { await saveSpringVisionArchiveSnapshot(db, current.data.season_id); }
        catch (archiveError) { console.error("Moderation saved, but archive snapshot refresh failed:", submissionId, archiveError); }
        return json({ submission: update.data });
      }

      case "admin_set_season": {
        requireAdmin();
        const seasonId = String(body.seasonId || "");
        if (!seasonId) throw new Error("Не указан сезон.");
        const allowed = ["title","logo_url","description","status","registration_opens_at","registration_closes_at","jury_deadline","televote_deadline","contest_at","televote_minutes","participant_list_published","draw_published","jury_voting_open","jury_results_published","televote_open","televote_results_published","overall_results_published","twitch_url","twitch_published","recording_published","recording_storage_path","combined_recap_storage_path"];
        const patch: Record<string, unknown> = {};
        for (const key of allowed) if (Object.prototype.hasOwnProperty.call(body, key)) patch[key] = body[key];
        // A phase cannot advertise televoting while the season remains in jury voting.
        if (patch.televote_open === true) {
          patch.status = "televoting";
          patch.jury_voting_open = false;
        } else if (patch.jury_voting_open === true) {
          patch.status = "jury_voting";
          patch.televote_open = false;
        } else if (patch.status === "televoting") {
          patch.jury_voting_open = false;
        }
        if (!Object.keys(patch).length) throw new Error("Нет параметров для обновления.");
        const previousSeasonResult = await db.from("seasons").select("id,title,televote_open").eq("id", seasonId).single();
        if (previousSeasonResult.error || !previousSeasonResult.data) throw new Error("Не удалось прочитать текущие настройки сезона.");
        const wasTelevoteOpen = previousSeasonResult.data.televote_open === true;
        const result = await db.from("seasons").update(patch).eq("id", seasonId).select("*").single();
        if (result.error) throw new Error("Не удалось обновить сезон: " + result.error.message);

        // Manual close transition: privately deliver the final televote tally to every admin.
        let televoteAdminNotification: { sent: number; failed: number } | null = null;
        if (wasTelevoteOpen && patch.televote_open === false) {
          try {
          const [ballotsResult, submissionsResult, adminsResult] = await Promise.all([
            db.from("televote_ballots").select("id").eq("season_id", seasonId),
            db.from("submissions").select("id,country_code,artist,song_title,televote_adjustment,countries(name)").eq("season_id", seasonId).eq("status", "approved"),
            db.from("profiles").select("telegram_id,display_name").in("role", ["admin", "super_admin"]).not("telegram_id", "is", null),
          ]);
          if (ballotsResult.error) throw new Error("Телеголосование закрыто, но не удалось получить число бюллетеней: " + ballotsResult.error.message);
          if (submissionsResult.error) throw new Error("Телеголосование закрыто, но не удалось получить список участников: " + submissionsResult.error.message);
          if (adminsResult.error) throw new Error("Телеголосование закрыто, но не удалось получить список администраторов: " + adminsResult.error.message);

          const ballotIds = (ballotsResult.data || []).map((row: any) => row.id);
          let pointRows: any[] = [];
          if (ballotIds.length) {
            const pointsResult = await db.from("televote_points").select("target_submission_id,points").in("ballot_id", ballotIds);
            if (pointsResult.error) throw new Error("Телеголосование закрыто, но не удалось рассчитать результаты: " + pointsResult.error.message);
            pointRows = pointsResult.data || [];
          }
          const totals = new Map<string, number>();
          for (const row of pointRows) {
            const key = String(row.target_submission_id);
            totals.set(key, (totals.get(key) || 0) + Number(row.points || 0));
          }
          const ranking = (submissionsResult.data || []).map((submission: any) => ({
            ...submission,
            total: (totals.get(String(submission.id)) || 0) + Number(submission.televote_adjustment || 0),
          })).sort((a: any, b: any) => b.total - a.total || String(a.country_code).localeCompare(String(b.country_code)));

          const lines = [
            "SpringVision — итоги телеголосования",
            "Сезон: " + String(result.data.title || previousSeasonResult.data.title || "Без названия"),
            "Получено голосов: " + ballotIds.length,
            "",
            ...ranking.map((row: any, index: number) => {
              const country = Array.isArray(row.countries) ? row.countries[0] : row.countries;
              const countryName = country?.name || row.country_code || "Страна";
              return `${index + 1}. ${countryName} — ${row.total} баллов\n   ${row.artist || "Исполнитель"} — «${row.song_title || "Без названия"}»`;
            }),
            "",
            "Это служебное сообщение для администраторов. Результаты не опубликованы на сайте автоматически.",
          ];
          const message = lines.join("\n");
          const adminIds = [...new Set((adminsResult.data || []).map((row: any) => Number(row.telegram_id)).filter((id: number) => Number.isSafeInteger(id) && id > 0))];
          let sent = 0, failed = 0;
          for (const adminId of adminIds) {
            try {
              await sendTelegram(botToken, adminId, message.slice(0, 3900));
              sent++;
            } catch (error) {
              failed++;
              console.error("Failed to send televote results to admin", adminId, error);
            }
          }
          televoteAdminNotification = { sent, failed };
          } catch (notifyError) {
            console.error("Televote closed, but admin result notification failed:", notifyError);
            televoteAdminNotification = { sent: 0, failed: 1 };
          }
        }
        if (patch.status === "finished" || patch.status === "archived") {
          await db.from("season_jury").update({revoked_at:new Date().toISOString()}).eq("season_id",seasonId).is("revoked_at",null);
        }
        await writeAudit("season_settings_updated", "season", seasonId, patch);
        let archiveSaved = false;
        let archiveWarning: string | null = null;
        if (["finished", "archived"].includes(result.data.status) || result.data.overall_results_published === true) {
          try {
            await saveSpringVisionArchiveSnapshot(db, seasonId);
            archiveSaved = true;
          } catch (archiveError) {
            archiveWarning = archiveError instanceof Error ? archiveError.message : "Не удалось обновить архив.";
            console.error("Season settings saved, but archive snapshot failed:", seasonId, archiveError);
          }
        }
        return json({ season: result.data, archiveSaved, archiveWarning });
      }

      case "admin_close_jury": {
        requireAdmin();
        const seasonId = String(body.seasonId || "");
        if (!seasonId) throw new Error("Не указан сезон.");
        const season = await seasonById(seasonId);
        if (!season.jury_voting_open) throw new Error("Голосование жюри уже закрыто.");
        const [juryResult, submissionsResult, votesResult] = await Promise.all([
          db.from("season_jury").select("user_id,submission_id").eq("season_id", seasonId).is("revoked_at", null),
          db.from("submissions").select("id,user_id").eq("season_id", seasonId).eq("status", "approved"),
          db.from("jury_votes").select("juror_id").eq("season_id", seasonId),
        ]);
        if (juryResult.error) throw new Error("Не удалось получить список жюри: " + juryResult.error.message);
        if (submissionsResult.error) throw new Error("Не удалось получить участников: " + submissionsResult.error.message);
        if (votesResult.error) throw new Error("Не удалось проверить голоса: " + votesResult.error.message);
        const existingVoters = new Set((votesResult.data || []).map((row: any) => String(row.juror_id)));
        const submissions = submissionsResult.data || [];
        let randomBallots = 0;
        let unableToAssign = 0;
        for (const juror of juryResult.data || []) {
          if (existingVoters.has(String(juror.user_id))) continue;
          const ownId = juror.submission_id || submissions.find((row: any) => row.user_id === juror.user_id)?.id || null;
          const eligible = submissions.filter((row: any) => row.id !== ownId);
          for (let i = eligible.length - 1; i > 0; i--) {
            const j = crypto.getRandomValues(new Uint32Array(1))[0] % (i + 1);
            [eligible[i], eligible[j]] = [eligible[j], eligible[i]];
          }
          if (eligible.length < POINTS.length) {
            unableToAssign++;
            continue;
          }
          const saved = await db.from("jury_votes").insert(POINTS.map((points, index) => ({
            season_id: seasonId, juror_id: juror.user_id, target_submission_id: eligible[index].id,
            points, is_random_fallback: true,
          })));
          if (saved.error) {
            if (saved.error.code === "23505") continue;
            throw new Error("Не удалось назначить автоматические оценки: " + saved.error.message);
          }
          randomBallots++;
        }
        const closed = await db.from("seasons").update({ jury_voting_open: false }).eq("id", seasonId).select("id").single();
        if (closed.error) throw new Error("Не удалось закрыть голосование жюри: " + closed.error.message);
        await writeAudit("jury_voting_manually_closed", "season", seasonId, { random_ballots: randomBallots, unable_to_assign: unableToAssign });
        return json({ ok: true, randomBallots, unableToAssign });
      }

      case "admin_delete_season": {
        requireAdmin();
        const seasonId = String(body.seasonId || "");
        const confirmTitle = String(body.confirmTitle || "").trim();
        if (!seasonId || !confirmTitle) throw new Error("Не указан сезон или подтверждение.");
        const seasonResult = await db.from("seasons")
          .select("id,season_number,title,logo_url,recording_storage_path,combined_recap_storage_path")
          .eq("id", seasonId).maybeSingle();
        if (seasonResult.error || !seasonResult.data) throw new Error("Сезон не найден.");
        const season = seasonResult.data;
        if (confirmTitle !== season.title) throw new Error("Название сезона не совпадает. Удаление отменено.");
        // Save every submitted entry before cascading season data is removed.
        const archiveSnapshot = await saveSpringVisionArchiveSnapshot(db, seasonId);
        const submissionsResult = await db.from("submissions")
          .select("recap_storage_path,performer_photo_storage_path").eq("season_id", seasonId);
        if (submissionsResult.error) throw new Error("Не удалось подготовить файлы сезона к удалению: " + submissionsResult.error.message);
        const paths = new Set<string>();
        const addPath = (value: unknown) => { if (typeof value === "string" && value.trim()) paths.add(value.trim()); };
        addPath(season.recording_storage_path);
        addPath(season.combined_recap_storage_path);
        if (typeof season.logo_url === "string" && season.logo_url.startsWith("storage:")) addPath(season.logo_url.slice("storage:".length));
        for (const row of submissionsResult.data || []) {
          addPath(row.recap_storage_path);
          addPath(row.performer_photo_storage_path);
        }
        const removed = await db.from("seasons").delete().eq("id", seasonId).select("id").maybeSingle();
        if (removed.error) throw new Error("Не удалось удалить сезон: " + removed.error.message);
        if (!removed.data) throw new Error("Сезон уже был удалён.");
        const filePaths = [...paths];
        // Archive media is intentionally retained so historical recaps and photos keep working.
        await writeAudit("season_deleted", "season", seasonId, {
          season_number: season.season_number,
          title: season.title,
          archive_snapshot_saved: true,
          archive_public: Boolean(archiveSnapshot.is_public),
          storage_files_retained: filePaths.length,
        });
        return json({ ok: true, storageRetained: filePaths.length, archivePublic: Boolean(archiveSnapshot.is_public) });
      }

      case "admin_draw": {
        requireAdmin();
        const seasonId = String(body.seasonId || "");
        const result = await db.from("submissions").select("id").eq("season_id", seasonId).eq("status", "approved");
        if (result.error) throw new Error(result.error.message);
        const shuffled = [...(result.data || [])];
        for (let i = shuffled.length - 1; i > 0; i--) {
          const j = crypto.getRandomValues(new Uint32Array(1))[0] % (i + 1);
          [shuffled[i], shuffled[j]] = [shuffled[j], shuffled[i]];
        }
        for (let i = 0; i < shuffled.length; i++) {
          const update = await db.from("submissions").update({ performance_order: i + 1 }).eq("id", shuffled[i].id);
          if (update.error) throw new Error("Ошибка жеребьёвки: " + update.error.message);
        }
        await db.from("seasons").update({ status: "drawn", draw_published: false, participant_list_published: false }).eq("id", seasonId);
        await writeAudit("draw_generated", "season", seasonId, { participants: shuffled.length });
        return json({ count: shuffled.length, published: false });
      }

      case "jury_submit": {
        const seasonId = String(body.seasonId || "");
        const votes = body.votes as Array<{ submissionId: string; points: number }>;
        if (!Array.isArray(votes) || votes.length !== 10) throw new Error("Нужно распределить ровно 10 оценок.");
        if ([...votes].map(v => v.points).sort((a,b)=>b-a).join(",") !== POINTS.join(",")) throw new Error("Используйте баллы 12, 10 и от 8 до 1 без повторов.");
        if (new Set(votes.map(v=>v.submissionId)).size !== 10) throw new Error("Нельзя голосовать за одну страну дважды.");
        const season = await seasonById(seasonId);
        if (!season.jury_voting_open || season.status !== "jury_voting") throw new Error("Голосование жюри закрыто.");
        if (season.jury_deadline && Date.now() > Date.parse(season.jury_deadline)) throw new Error("Срок голосования истёк.");
        const jury = await db.from("season_jury").select("submission_id").eq("season_id",seasonId).eq("user_id",profile.id).is("revoked_at",null).maybeSingle();
        if (jury.error || !jury.data) throw new Error("У вас нет права жюри в этом сезоне.");
        const own = await db.from("submissions").select("id").eq("season_id",seasonId).eq("user_id",profile.id).eq("status","approved").maybeSingle();
        if (own.error) throw new Error("Не удалось проверить вашу заявку: " + own.error.message);
        const targets = await db.from("submissions").select("id,user_id,status").eq("season_id",seasonId).in("id",votes.map(v=>v.submissionId)).eq("status","approved");
        if (targets.error || targets.data?.length !== 10) throw new Error("В голосовании есть участник, которого нет в утверждённом списке.");
        const ownSubmissionId = jury.data.submission_id || own.data?.id || null;
        const ownTarget = (targets.data || []).find((row: any) =>
          String(row.id) === String(ownSubmissionId) ||
          String(row.user_id) === String(profile.id)
        );
        if (ownTarget) {
          throw new Error("Жюри не может голосовать за собственную страну ни одним баллом.");
        }
        const saved = await db.rpc("replace_springvision_jury_ballot", {
          p_season_id: seasonId,
          p_juror_id: profile.id,
          p_votes: votes.map(v => ({ submissionId: v.submissionId, points: v.points })),
        });
        if (saved.error) throw new Error("Не удалось сохранить оценки. Старый бюллетень сохранён. " + saved.error.message);
        await writeAudit("jury_vote_submitted","season",seasonId);
        return json({ ok: true });
      }

      case "televote_submit": {
        const seasonId = String(body.seasonId || "");
        const votes = body.votes as Array<{ submissionId: string; points: number }>;
        if (!seasonId || !Array.isArray(votes) || votes.length !== 10) throw new Error("Нужно распределить ровно 10 оценок.");
        if (votes.some(v => !v || typeof v.submissionId !== "string" || !Number.isInteger(v.points))) throw new Error("В бюллетене есть некорректная запись.");
        if ([...votes].map(v=>v.points).sort((a,b)=>b-a).join(",") !== POINTS.join(",")) throw new Error("Используйте баллы 12, 10 и от 8 до 1 без повторов.");
        if (new Set(votes.map(v=>v.submissionId)).size !== 10) throw new Error("Нельзя голосовать за одну страну дважды.");
        const season = await seasonById(seasonId);
        if (!season.televote_open || season.status !== "televoting") throw new Error("Телеголосование закрыто.");

        const saved = await db.rpc("submit_springvision_televote_ballot", {
          p_season_id: seasonId,
          p_voter_id: profile.id,
          p_votes: votes.map(v => ({ submissionId: v.submissionId, points: v.points })),
        });
        if (saved.error) {
          const message = String(saved.error.message || "");
          if (/televoting is closed/i.test(message)) throw new Error("Телеголосование закрыто.");
          if (/already been submitted/i.test(message) || saved.error.code === "23505") throw new Error("Вы уже голосовали в этом сезоне, в том числе через текстового помощника. Повторный голос невозможен.");
          if (/approved submission|different targets|score set/i.test(message)) throw new Error("В бюллетене есть недоступный участник или некорректные баллы.");
          throw new Error("Не удалось сохранить телеголосование. " + message);
        }
        return json({ ok: true, alreadySubmitted: false });
      }

      case "admin_upload_season_image": {
        requireAdmin();
        if (!form) throw new Error("Прикрепите изображение сезона.");
        const seasonId = String(body.seasonId || "");
        if (!seasonId) throw new Error("Не указан сезон.");
        const season = await seasonById(seasonId);
        const file = form.get("file");
        if (!(file instanceof File)) throw new Error("Файл изображения не найден.");
        if (!file.size || file.size > 10 * 1024 * 1024) throw new Error("Изображение должно быть не пустым и не превышать 10 МБ.");
        if (!["image/png", "image/jpeg", "image/webp"].includes(file.type)) throw new Error("Поддерживаются только PNG, JPG и WebP.");
        const safeName = file.name.replace(/[^a-zA-Z0-9._-]/g, "_").slice(-80) || "season-image";
        const path = `season-logos/${seasonId}/${crypto.randomUUID()}-${safeName}`;
        const uploaded = await db.storage.from(BUCKET).upload(path, file, { contentType: file.type, upsert: false });
        if (uploaded.error) throw new Error("Не удалось загрузить изображение: " + uploaded.error.message);
        const updated = await db.from("seasons").update({ logo_url: "storage:" + path }).eq("id", seasonId).select("id,logo_url").single();
        if (updated.error) {
          await db.storage.from(BUCKET).remove([path]);
          throw new Error("Не удалось сохранить изображение сезона: " + updated.error.message);
        }
        // Retain prior season artwork because an existing archive snapshot may still reference it.
        await writeAudit("season_image_uploaded", "season", seasonId);
        try { await saveSpringVisionArchiveSnapshot(db, seasonId); }
        catch (archiveError) { console.error("Season image saved, but archive snapshot refresh failed:", seasonId, archiveError); }
        return json({ ok: true, logo_url: updated.data.logo_url });
      }

      case "admin_upload_recording": {
        requireAdmin();
        if (!form) throw new Error("Прикрепите файл записи.");
        const seasonId = String(body.seasonId || "");
        const file = form.get("file");
        if (!(file instanceof File)) throw new Error("Файл записи не найден.");
        const path = `recordings/${seasonId}/${crypto.randomUUID()}-${file.name.replace(/[^a-zA-Z0-9._-]/g,"_").slice(-80)}`;
        await uploadFile(file,path);
        const update = await db.from("seasons").update({recording_storage_path:path}).eq("id",seasonId);
        if (update.error) { await db.storage.from(BUCKET).remove([path]); throw new Error(update.error.message); }
        await writeAudit("recording_uploaded","season",seasonId);
        try { await saveSpringVisionArchiveSnapshot(db, seasonId); }
        catch (archiveError) { console.error("Recording uploaded, but archive snapshot refresh failed:", seasonId, archiveError); }
        return json({ ok:true, path });
      }

      case "admin_notify": {
        requireAdmin();
        const audience = String(body.audience || "");
        const title = String(body.title || "").trim();
        const message = String(body.message || "").trim();
        const seasonId = body.seasonId ? String(body.seasonId) : null;
        if (!["all","participants","jury","unvoted_jury"].includes(audience) || !title || !message) throw new Error("Проверьте аудиторию, заголовок и текст уведомления.");
        const notification = await db.from("notifications").insert({season_id:seasonId,created_by:profile.id,audience,title,message}).select("id").single();
        if (notification.error) throw new Error(notification.error.message);
        let recipientIds: string[] = [];
        if (audience === "all") {
          const r=await db.from("profiles").select("id"); recipientIds=(r.data||[]).map(x=>x.id);
        } else if (audience === "participants" && seasonId) {
          const r=await db.from("submissions").select("user_id").eq("season_id",seasonId).eq("status","approved"); recipientIds=[...new Set((r.data||[]).map(x=>x.user_id))];
        } else if ((audience === "jury" || audience === "unvoted_jury") && seasonId) {
          const r=await db.from("season_jury").select("user_id").eq("season_id",seasonId).is("revoked_at",null); recipientIds=[...new Set((r.data||[]).map(x=>x.user_id))];
          if (audience==="unvoted_jury") {
            const votes=await db.from("jury_votes").select("juror_id").eq("season_id",seasonId);
            const voted=new Set((votes.data||[]).map(x=>x.juror_id)); recipientIds=recipientIds.filter(id=>!voted.has(id));
          }
        }
        const recipients=recipientIds.length?await db.from("profiles").select("id,telegram_id").in("id",recipientIds):{data:[],error:null};
        let sent=0,failed=0;
        for (const recipient of recipients.data||[]) {
          let status="sent", errorText=null;
          try { await sendTelegram(botToken,Number(recipient.telegram_id),`${title}\n\n${message}`); sent++; }
          catch (e) { status="blocked"; errorText=e instanceof Error?e.message:"Telegram delivery failed"; failed++; }
          await db.from("notification_deliveries").upsert({notification_id:notification.data.id,user_id:recipient.id,status,error_text:errorText,attempted_at:new Date().toISOString()},{onConflict:"notification_id,user_id"});
        }
        await writeAudit("notification_sent","notification",notification.data.id,{audience,sent,failed});
        return json({ok:true,sent,failed,notice:"Telegram не может написать пользователю, который никогда не запускал бота."});
      }

      default:
        return json({ error: "Неизвестное действие API." }, 400);
    }
  } catch (error) {
    return json({ error: error instanceof Error ? error.message : "Внутренняя ошибка." }, 400);
  }
});
