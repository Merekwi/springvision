import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8" },
  });

const REPLY_TEXT =
  "🤖 Это автоматический бот SpringVision.\n" +
  "Бот не принимает сообщения, и ваше сообщение никто не получит.\n\n" +
  "Регистрация и голосование проходят в мини-приложении. Нажмите кнопку OPEN слева внизу.\n\n" +
  "По техническим вопросам: @merekwi";

async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

type TelegramApiResponse = {
  httpStatus: number;
  ok?: boolean;
  description?: string;
  [key: string]: unknown;
};

async function telegramCall(token: string, method: string, body: Record<string, unknown> = {}): Promise<TelegramApiResponse> {
  const response = await fetch("https://api.telegram.org/bot" + token + "/" + method, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const data: Record<string, unknown> = await response.json().catch((): Record<string, unknown> => ({}));
  return { httpStatus: response.status, ...data } as TelegramApiResponse;
}

function publicWebhookInfo(info: Record<string, any>) {
  let host: string | null = null;
  let path: string | null = null;
  if (typeof info.url === "string" && info.url) {
    try {
      const parsed = new URL(info.url);
      host = parsed.host;
      path = parsed.pathname;
    } catch {
      host = "invalid-url";
    }
  }
  return {
    configured: Boolean(info.url),
    host,
    path,
    pending_update_count: info.pending_update_count ?? null,
    last_error_date: info.last_error_date ?? null,
    last_error_message: info.last_error_message ?? null,
    allowed_updates: info.allowed_updates ?? [],
    max_connections: info.max_connections ?? null,
  };
}

async function checkPollingConflict(token: string) {
  const probe = await telegramCall(token, "getUpdates", { timeout: 1 });
  const description = String(probe.description || "");
  if (!probe.ok && /terminated by other getUpdates request|other getUpdates request/i.test(description)) {
    return { conflict: true, description };
  }
  if (!probe.ok && Number(probe.httpStatus) === 409) {
    return { conflict: true, description: description || "Telegram сообщил о конфликте getUpdates." };
  }
  if (!probe.ok) throw new Error(description || "Не удалось проверить режим получения обновлений Telegram.");
  return { conflict: false, description: "" };
}

async function sendReply(token: string, chatId: number, messageId: number) {
  const sent = await telegramCall(token, "sendMessage", {
    chat_id: chatId,
    text: REPLY_TEXT,
    reply_to_message_id: messageId,
    disable_web_page_preview: true,
  });
  if (!sent.ok) {
    const error = new Error(String(sent.description || "Telegram sendMessage failed"));
    (error as any).telegramStatus = Number(sent.httpStatus || 500);
    throw error;
  }
}

async function sendDirect(token: string, chatId: number, text: string) {
  const sent = await telegramCall(token, "sendMessage", {
    chat_id: chatId, text, disable_web_page_preview: true,
  });
  if (!sent.ok) {
    const error = new Error(String(sent.description || "Telegram sendMessage failed"));
    (error as any).telegramStatus = Number(sent.httpStatus || 500);
    throw error;
  }
}


async function sendUbmVotingArticle(token: string, chatId: number) {
  const text =
    "<b>🎤 SPRINGVISION · UNITED BY MUSIC</b>\n\n" +
    "<b>ОТБОР UBM — ТВОЙ ГОЛОС РЕШАЕТ</b>\n\n" +
    "В специальном голосовании представлены три песни. Прослушай композиции, сравни их и выбери ту, которая заслуживает твоей поддержки.\n\n" +
    "🗳 Каждый участник может отдать только один голос.\n" +
    "📊 Промежуточные результаты доступны на странице голосования.\n\n" +
    "<b>Выбери фаворита и поддержи его!</b>";
  const sent = await telegramCall(token, "sendMessage", {
    chat_id: chatId,
    text,
    parse_mode: "HTML",
    disable_web_page_preview: true,
    reply_markup: {
      inline_keyboard: [[
        { text: "Голосовать в отборе", url: "https://t.me/SpringVisionnbot?startapp=ubm" }
      ]]
    }
  });
  if (!sent.ok) {
    const error = new Error(String(sent.description || "Telegram sendMessage failed"));
    (error as any).telegramStatus = Number(sent.httpStatus || 500);
    throw error;
  }
}


async function sendOwnerJuryReportNow(db: any, token: string, ownerTelegramId: number) {
  const active = await db.from("seasons").select("id,title,season_number,jury_deadline")
    .eq("status", "jury_voting").eq("jury_voting_open", true);
  if (active.error) throw new Error("Не удалось получить активные голосования: " + active.error.message);
  let sent = 0, completed = 0;
  for (const season of active.data || []) {
    const [jr, vr, sr] = await Promise.all([
      db.from("season_jury").select("user_id,submission_id").eq("season_id", season.id).is("revoked_at", null),
      db.from("jury_votes").select("juror_id").eq("season_id", season.id),
      db.from("submissions").select("id,user_id,country_code,countries(name)").eq("season_id", season.id).eq("status", "approved")
    ]);
    if (jr.error || vr.error || sr.error) throw new Error("Не удалось собрать данные жюри сезона " + season.title);
    const jurors = jr.data || [];
    if (!jurors.length) continue;
    const voted = new Set((vr.data || []).map((row: any) => String(row.juror_id)));
    const pending = jurors.filter((row: any) => !voted.has(String(row.user_id)));
    const pr = await db.from("profiles").select("id,telegram_username").in("id", jurors.map((row: any) => row.user_id));
    if (pr.error) throw new Error("Не удалось получить Telegram-имена жюри.");
    const profiles = new Map((pr.data || []).map((row: any) => [String(row.id), row]));
    const subs = sr.data || [];
    const byId = new Map(subs.map((row: any) => [String(row.id), row]));
    const byUser = new Map(subs.map((row: any) => [String(row.user_id), row]));
    if (!pending.length) {
      await sendDirect(token, ownerTelegramId, "🏁 SPRINGVISION · " + season.title + "\n\nВсе представители жюри проголосовали. Таблица позора закрыта.\n\nВсего жюри: " + jurors.length + "/" + jurors.length + ".");
      completed++; sent++; continue;
    }
    const lines = pending.map((juror: any, index: number) => {
      const submission = (juror.submission_id && byId.get(String(juror.submission_id))) || byUser.get(String(juror.user_id));
      const relation = submission?.countries;
      const country = (Array.isArray(relation) ? relation[0]?.name : relation?.name) || submission?.country_code || "Страна не указана";
      const profile: any = profiles.get(String(juror.user_id));
      const username = String(profile?.telegram_username || "").trim().replace(/^@+/, "");
      return (index + 1) + ". " + country + " — " + (username ? "@" + username : "username не указан");
    });
    const deadline = season.jury_deadline ? new Date(season.jury_deadline).toLocaleString("ru-RU", { timeZone: "Europe/Moscow" }) : "не установлен";
    const message = "🚨 SPRINGVISION · ТАБЛИЦА ПОЗОРА\nСезон: " + season.title + "\n\n" + lines.join("\n") +
      "\n\nНе проголосовали: " + pending.length + " из " + jurors.length + "\nДедлайн: " + deadline +
      "\n\nЭто принудительная проверка по команде администратора.";
    await sendDirect(token, ownerTelegramId, message);
    const saved = await db.from("springvision_jury_report_state").upsert({
      season_id: season.id, last_sent_at: new Date().toISOString(), updated_at: new Date().toISOString()
    }, { onConflict: "season_id" });
    if (saved.error) console.error("Could not update jury report timestamp:", saved.error.message);
    sent++;
  }
  if (!sent) await sendDirect(token, ownerTelegramId, "ℹ️ Сейчас нет открытого голосования жюри. Таблица позора не сформирована.");
  return { sent, completed };
}

Deno.serve(async (request: Request) => {
  const token = Deno.env.get("TELEGRAM_BOT_TOKEN");
  const supabaseUrl = Deno.env.get("SUPABASE_URL");
  const serviceRoleKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
  if (!token || !supabaseUrl || !serviceRoleKey) {
    return json({ ok: false, error: "Не настроены серверные переменные Telegram/Supabase." }, 503);
  }

  if (request.method === "GET") return json({ ok: true, service: "SpringVision Telegram autoresponder", status: "active" });

  if (request.method !== "POST") return json({ ok: false, error: "Method not allowed." }, 405);

  const expectedSecret = await sha256Hex("SpringVision Telegram webhook v1:" + token);
  const receivedSecret = request.headers.get("x-telegram-bot-api-secret-token") || "";
  if (receivedSecret !== expectedSecret) return json({ ok: false, error: "Forbidden." }, 403);

  let update: Record<string, any>;
  try {
    update = await request.json();
  } catch {
    return json({ ok: false, error: "Invalid JSON." }, 400);
  }

  const updateId = Number(update.update_id);
  if (!Number.isSafeInteger(updateId) || updateId < 0) return json({ ok: false, error: "Invalid update_id." }, 400);
  const message = update.message;
  if (!message || !message.chat || !Number.isSafeInteger(Number(message.chat.id))) return json({ ok: true, ignored: true });
  if (message.from?.is_bot || message.chat.type !== "private") return json({ ok: true, ignored: true });

  const db = createClient(supabaseUrl, serviceRoleKey, {
    auth: { persistSession: false, autoRefreshToken: false },
  });

  const claim = await db.from("telegram_bot_updates")
    .insert({ update_id: updateId })
    .select("update_id")
    .maybeSingle();

  if (claim.error?.code === "23505") return json({ ok: true, duplicate: true });
  if (claim.error) {
    console.error("Could not claim Telegram update:", updateId, claim.error.message);
    return json({ ok: false, error: "Temporary database error." }, 503);
  }

  try {
    const chatId = Number(message.chat.id);
    const rawText = String(message.text || "").trim();
    const parts = rawText.split(/\s+/);
    const command = String(parts[0] || "").split("@")[0].toLowerCase();
    const startPayload = command === "/start" ? String(parts[1] || "") : "";
    if (command === "/start") {
      if (startPayload.startsWith("svassist_")) {
        const linkToken = startPayload.slice("svassist_".length);
        if (!/^[a-f0-9]{54}$/.test(linkToken)) {
          await sendDirect(token, chatId, "Ссылка привязки повреждена. Вернитесь в текстовый бот SpringVision и создайте новую.");
        } else {
          const tokenHash = await sha256Hex(linkToken);
          const challenge = await db.from("springvision_assistant_link_challenges")
            .select("token_hash,assistant_telegram_id")
            .eq("token_hash", tokenHash)
            .eq("assistant_telegram_id", chatId)
            .is("linked_at", null)
            .gt("expires_at", new Date().toISOString())
            .maybeSingle();
          if (challenge.error || !challenge.data) {
            await sendDirect(token, chatId, "Код привязки не найден, уже использован или истёк. Вернитесь в текстовый бот и запросите новую ссылку.");
          } else {
            const ownerId = Number(Deno.env.get("SPRINGVISION_OWNER_TELEGRAM_ID") || 0);
            const profilePayload: Record<string, unknown> = {
              telegram_id: chatId,
              telegram_username: typeof message.from?.username === "string" ? message.from.username : null,
              display_name: [message.from?.first_name, message.from?.last_name]
                .filter((value) => typeof value === "string" && value.trim()).join(" ").slice(0, 160) || "Участник",
            };
            if (ownerId && chatId === ownerId) profilePayload.role = "super_admin";
            const profile = await db.from("profiles")
              .upsert(profilePayload, { onConflict: "telegram_id" })
              .select("id")
              .single();
            if (profile.error || !profile.data) {
              await sendDirect(token, chatId, "Не удалось связать профиль SpringVision. Попробуйте ещё раз позже.");
            } else {
              const linked = await db.from("springvision_assistant_link_challenges")
                .update({ linked_telegram_id: chatId, linked_at: new Date().toISOString() })
                .eq("token_hash", tokenHash)
                .eq("assistant_telegram_id", chatId)
                .is("linked_at", null)
                .gt("expires_at", new Date().toISOString())
                .select("token_hash")
                .maybeSingle();
              if (linked.error || !linked.data) {
                await sendDirect(token, chatId, "Код уже использован или истёк. Вернитесь в текстовый бот и запросите новую ссылку.");
              } else {
                await sendDirect(token, chatId, "✅ Аккаунт SpringVision привязан к текстовому помощнику. Вернитесь в новый бот и нажмите «Проверить привязку».");
              }
            }
          }
        }
      } else {
        const ownerId = Number(Deno.env.get("SPRINGVISION_OWNER_TELEGRAM_ID") || 0);
        if (ownerId && chatId === ownerId) {
          await sendDirect(token, chatId,
            "✅ SpringVision подключён. Отчёты по жюри приходят автоматически каждые 5 часов во время голосования.\\n\\nКоманды администратора:\\n/shame_report — повторить отчёт по жюри.\\n/ubm_post — получить публикацию с кнопкой голосования UBM.");
        } else {
          await sendReply(token, chatId, Number(message.message_id));
        }
      }
    } else if (command === "/ubm_post" || command === "/отбор") {
      const ownerId = Number(Deno.env.get("SPRINGVISION_OWNER_TELEGRAM_ID") || 0);
      if (!ownerId || chatId !== ownerId) {
        await sendReply(token, chatId, Number(message.message_id));
      } else {
        await sendUbmVotingArticle(token, chatId);
      }
    } else if (command === "/shame_report" || command === "/таблица") {
      const ownerId = Number(Deno.env.get("SPRINGVISION_OWNER_TELEGRAM_ID") || 0);
      if (!ownerId || chatId !== ownerId) {
        await sendReply(token, chatId, Number(message.message_id));
      } else {
        try {
          const result = await sendOwnerJuryReportNow(db, token, ownerId);
          console.log("Manual jury report completed:", result);
        } catch (error) {
          console.error("Manual jury report failed:", error);
          await sendDirect(token, chatId, "❌ Не удалось отправить таблицу позора. Проверьте логи функции telegram-bot.");
        }
      }
    } else {
      await sendReply(token, chatId, Number(message.message_id));
    }
    if (updateId % 100 === 0) {
      await db.from("telegram_bot_updates").delete()
        .lt("received_at", new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString());
    }
    return json({ ok: true });
  } catch (error) {
    const status = Number((error as any)?.telegramStatus || 500);
    if (status === 429 || status >= 500) {
      await db.from("telegram_bot_updates").delete().eq("update_id", updateId);
      console.error("Temporary Telegram delivery error:", updateId);
      return json({ ok: false, error: "Telegram delivery temporarily failed." }, 503);
    }
    console.error("Telegram could not deliver autoresponse:", updateId, status);
    return json({ ok: true, delivery: "unavailable" });
  }
});