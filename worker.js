// ============================================================
// Agentify Telegram Bot — Cloudflare Workers (webhook)
// v7.5 — фікс username detection, дублі, ім'я як нік, кнопки налаштувань у картці
// ============================================================

const TT_BASE        = 'https://api.teamtailor.com/v1';
const TT_API_VERSION = '20240904';
const SESSION_TTL    = 60 * 60 * 24 * 30;

const FIXED_TAGS = [
  'telegram',
  'alexandra (recruiter)',
  'alexandra (recruiter/sourcer)',
  'anastasiia (recruiter)',
  'daryna (recruiter)',
  'daryna (sourcer)',
  'julia (sourcer)',
  'maryna (recruiter/sourcer)',
  'oleksandra (sourcer)',
  'ruslana (recruiter)',
  'serhii (recruiter)',
  'sofia (recruiter)',
  'valentyna (sourcer)',
  'victoriia (sourcer)'
];

const RECRUITER_TAGS = FIXED_TAGS.filter(t => t !== 'telegram');

const ttHeaders = (apiKey) => ({
  'Authorization': `Token token=${apiKey}`,
  'Content-Type':  'application/vnd.api+json',
  'Accept':        'application/vnd.api+json',
  'X-Api-Version': TT_API_VERSION
});

const sleep = ms => new Promise(r => setTimeout(r, ms));

async function fetchWithRetry(url, options = {}, maxTries = 3) {
  let lastErr;
  for (let i = 0; i < maxTries; i++) {
    try {
      const resp = await fetch(url, options);
      if ((resp.status === 429 || resp.status >= 500) && i < maxTries - 1) {
        await sleep(Math.pow(2, i) * 600);
        continue;
      }
      return resp;
    } catch (err) {
      lastErr = err;
      if (i < maxTries - 1) await sleep(Math.pow(2, i) * 600);
    }
  }
  throw lastErr;
}

async function tgCall(method, params, token) {
  const resp = await fetch(`https://api.telegram.org/bot${token}/${method}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(params)
  });
  return resp.json();
}

async function sendMessage(chatId, text, extra, token) {
  return tgCall('sendMessage', { chat_id: chatId, text, parse_mode: 'Markdown', ...extra }, token);
}

async function deleteMessage(chatId, messageId, token) {
  return tgCall('deleteMessage', { chat_id: chatId, message_id: messageId }, token);
}

async function getTgUserInfo(username, token) {
  try {
    const r = await fetch(`https://api.telegram.org/bot${token}/getChat?chat_id=@${username}`);
    const d = await r.json();
    if (d.ok && d.result) {
      return {
        firstName: d.result.first_name || '',
        lastName:  d.result.last_name  || '',
        username:  d.result.username   || username
      };
    }
  } catch (e) {}
  return null;
}

async function getSession(userId, kv) {
  try {
    const raw = await kv.get(`session:${userId}`);
    return raw ? JSON.parse(raw) : defaultSession();
  } catch (e) { return defaultSession(); }
}

function defaultSession() {
  return {
    recruiterTag: null,
    awaitingRecruiterTag: false,
    jobId: null, jobTitle: null,
    locationId: null, locationTitle: null,
    departmentId: null, departmentTitle: null,
    roleId: null, roleTitle: null,
    awaitingJob: false, awaitingLocation: false,
    awaitingDepartment: false, awaitingRole: false,
    awaitingComment: false, awaitingResumeUrl: false,
    awaitingPhone: false, awaitingEmail: false,
    awaitingFirstName: false, awaitingTags: false,
    pendingCandidate: null
  };
}

async function saveSession(userId, session, kv) {
  await kv.put(`session:${userId}`, JSON.stringify(session), { expirationTtl: SESSION_TTL });
}

async function checkDuplicate(phone, username, email, firstName, lastName, apiKey) {
  const found = (b) => {
    if (b?.data?.length > 0) {
      const c = b.data[0];
      return {
        id:   c.id,
        name: `${c.attributes?.['first-name'] || ''} ${c.attributes?.['last-name'] || ''}`.trim(),
        url:  `https://app.teamtailor.com/candidates/${c.id}`
      };
    }
    return null;
  };

  if (phone) {
    const digits = phone.replace(/[^0-9]/g, '');
    const variants = new Set([
      phone, `+${digits}`, digits,
      digits.startsWith('0')   ? `+38${digits}`   : null,
      digits.startsWith('380') ? `+${digits}`      : null,
      digits.startsWith('380') ? digits.slice(2)   : null,
    ].filter(Boolean));

    for (const variant of variants) {
      try {
        const r = await fetchWithRetry(
          `${TT_BASE}/candidates?filter[phone]=${encodeURIComponent(variant)}`,
          { headers: ttHeaders(apiKey) }
        );
        if (r.ok) { const b = await r.json(); const res = found(b); if (res) return res; }
      } catch (e) {}
    }
  }

  if (email) {
    try {
      const r = await fetchWithRetry(
        `${TT_BASE}/candidates?filter[email]=${encodeURIComponent(email)}`,
        { headers: ttHeaders(apiKey) }
      );
      if (r.ok) { const b = await r.json(); const res = found(b); if (res) return res; }
    } catch (e) {}
  }

  if (username) {
    // Нормалізуємо username для порівняння
    const normUn = username.toLowerCase().replace(/^@/, '').replace(/^https?:\/\/t\.me\//, '').replace(/^t\.me\//, '').replace(/\/$/, '');
    const TG_FIELD = '1225749'; // id кастомного поля telegram

    // Перебираємо всі значення поля telegram посторінково
    try {
      let nextUrl = `${TT_BASE}/custom-field-values?filter[custom-field]=${TG_FIELD}&page[size]=30`;
      let pages = 0;
      while (nextUrl && pages < 100) {
        pages++;
        const r = await fetchWithRetry(nextUrl, { headers: ttHeaders(apiKey) });
        if (!r.ok) break;
        const b = await r.json();
        for (const cfv of (b?.data || [])) {
          const val = (cfv.attributes?.value || '').toLowerCase().replace(/^@/, '').replace(/^https?:\/\/t\.me\//, '').replace(/^t\.me\//, '').replace(/\/$/, '');
          if (val === normUn) {
            // Знайшли збіг — отримуємо owner (кандидата)
            const ownerUrl = cfv.relationships?.owner?.links?.related;
            if (ownerUrl) {
              try {
                const oR = await fetchWithRetry(ownerUrl, { headers: ttHeaders(apiKey) });
                if (oR.ok) {
                  const oB = await oR.json();
                  const c = oB?.data;
                  if (c && c.type === 'candidates') {
                    return {
                      id: c.id,
                      name: `${c.attributes?.['first-name'] || ''} ${c.attributes?.['last-name'] || ''}`.trim(),
                      url: `https://app.teamtailor.com/candidates/${c.id}`
                    };
                  }
                }
              } catch (e) {}
            }
          }
        }
        nextUrl = b?.links?.next || null;
      }
    } catch (e) {}
  }

  return null;
}

async function getJobs(apiKey) {
  try {
    const r = await fetchWithRetry(`${TT_BASE}/jobs?page[size]=30`, { headers: ttHeaders(apiKey) });
    if (!r.ok) return [];
    return (await r.json()).data || [];
  } catch (e) { return []; }
}

async function getLocations(apiKey) {
  try {
    const r = await fetchWithRetry(`${TT_BASE}/locations?page[size]=30`, { headers: ttHeaders(apiKey) });
    if (!r.ok) return [];
    return (await r.json()).data || [];
  } catch (e) { return []; }
}

async function getDepartments(apiKey) {
  try {
    const r = await fetchWithRetry(`${TT_BASE}/departments?page[size]=30`, { headers: ttHeaders(apiKey) });
    if (!r.ok) return [];
    return (await r.json()).data || [];
  } catch (e) { return []; }
}

async function getRoles(apiKey) {
  try {
    const r = await fetchWithRetry(`${TT_BASE}/roles?page[size]=30`, { headers: ttHeaders(apiKey) });
    if (!r.ok) return [];
    return (await r.json()).data || [];
  } catch (e) { return []; }
}

async function getCustomFields(apiKey) {
  try {
    const r = await fetchWithRetry(`${TT_BASE}/custom-fields?page[size]=30`, { headers: ttHeaders(apiKey) });
    if (!r.ok) return [];
    return (await r.json()).data || [];
  } catch (e) { return []; }
}

async function setCustomFieldValue(candidateId, cfId, value, apiKey) {
  try {
    const listR = await fetchWithRetry(
      `${TT_BASE}/custom-field-values?filter[owner_id]=${candidateId}&filter[custom_field_id]=${cfId}`,
      { headers: ttHeaders(apiKey) }
    );
    if (listR.ok) {
      const lb = await listR.json();
      const existing = lb?.data?.[0];
      if (existing) {
        await fetchWithRetry(`${TT_BASE}/custom-field-values/${existing.id}`, {
          method: 'PATCH', headers: ttHeaders(apiKey),
          body: JSON.stringify({ data: { type: 'custom-field-values', id: String(existing.id), attributes: { value } } })
        });
        return;
      }
    }
    await fetchWithRetry(`${TT_BASE}/custom-field-values`, {
      method: 'POST', headers: ttHeaders(apiKey),
      body: JSON.stringify({
        data: {
          type: 'custom-field-values',
          attributes: { value },
          relationships: {
            owner: { data: { type: 'candidates', id: String(candidateId) } },
            'custom-field': { data: { type: 'custom-fields', id: String(cfId) } }
          }
        }
      })
    });
  } catch (e) {}
}

async function uploadResumePdf(fileId, firstName, lastName, tgToken, ttApiKey) {
  try {
    const fileResp = await fetch(`https://api.telegram.org/bot${tgToken}/getFile?file_id=${fileId}`);
    const fileData = await fileResp.json();
    const filePath = fileData?.result?.file_path;
    if (!filePath) return null;
    const pdfResp = await fetch(`https://api.telegram.org/file/bot${tgToken}/${filePath}`);
    if (!pdfResp.ok) return null;
    const pdfBlob = await pdfResp.blob();
    const cleanFirst = (firstName || 'Candidate').replace(/[^a-zA-Z0-9а-яА-ЯіїєІЇЄ]/g, '_');
    const cleanLast  = (lastName  || '').replace(/[^a-zA-Z0-9а-яА-ЯіїєІЇЄ]/g, '_');
    const form = new FormData();
    form.append('file', pdfBlob, `Resume_${cleanFirst}${cleanLast ? '_' + cleanLast : ''}.pdf`);
    const uploadResp = await fetch('https://api.teamtailor.com/v1/files', {
      method: 'POST',
      headers: { 'Authorization': `Token token=${ttApiKey}`, 'X-Api-Version': TT_API_VERSION },
      body: form
    });
    if (!uploadResp.ok) return null;
    const uploadData = await uploadResp.json();
    return uploadData?.uri || uploadData?.data?.attributes?.url || null;
  } catch (e) { return null; }
}

async function createCandidate({ firstName, lastName, phone, email, username, tgLink, comment, resumeUrl, tags, jobId, locationId, departmentId, roleId }, apiKey) {
  const effectiveTgLink = username ? `t.me/${username}` : (tgLink || null);
  const noteLines = [
    username        ? `Telegram: @${username}`      : null,
    effectiveTgLink ? `Профіль: ${effectiveTgLink}` : null
  ].filter(Boolean);
  const notes    = noteLines.join('\n');
  const finalTags = tags && tags.length > 0 ? tags : ['telegram'];

  const attrs = {
    'first-name': firstName || 'Невідомо',
    'last-name':  lastName  || '',
    'phone':      phone     || null,
    'email':      email     || null,
    'pitch':      notes.substring(0, 300),
    'sourced':    true,
    'tags':       finalTags
  };
  if (resumeUrl && /^https?:\/\//i.test(resumeUrl)) attrs.resume = resumeUrl;

  const payload = { data: { type: 'candidates', attributes: attrs } };

  // location встановлюється окремим PATCH після створення
  const relationships = {};
  if (departmentId) relationships.department = { data: { type: 'departments', id: String(departmentId) } };
  if (roleId)       relationships.role       = { data: { type: 'roles',       id: String(roleId) } };
  if (Object.keys(relationships).length > 0) payload.data.relationships = relationships;

  const resp = await fetchWithRetry(`${TT_BASE}/candidates`, {
    method: 'POST', headers: ttHeaders(apiKey), body: JSON.stringify(payload)
  });
  const body = await resp.json();
  if (!resp.ok) throw new Error(`Teamtailor помилка (${resp.status}): ${body?.errors?.[0]?.detail || JSON.stringify(body)}`);

  const cId = body?.data?.id;

  // Спробувати встановити локацію через PATCH після створення
  if (cId && locationId) {
    try {
      await fetchWithRetry(`${TT_BASE}/candidates/${cId}`, {
        method: 'PATCH', headers: ttHeaders(apiKey),
        body: JSON.stringify({
          data: {
            type: 'candidates',
            id: String(cId),
            relationships: {
              location: { data: { type: 'locations', id: String(locationId) } }
            }
          }
        })
      });
    } catch (e) { console.error('Location PATCH error:', e); }
  }

  if (cId && jobId) {
    try {
      await fetchWithRetry(`${TT_BASE}/job-applications`, {
        method: 'POST', headers: ttHeaders(apiKey),
        body: JSON.stringify({ data: { type: 'job-applications', relationships: { candidate: { data: { type: 'candidates', id: String(cId) } }, job: { data: { type: 'jobs', id: String(jobId) } } } } })
      });
    } catch (e) {}
  }

  const fullNotes = [notes, comment ? `💬 Коментар: ${comment}` : null].filter(Boolean).join('\n\n');
  if (cId && fullNotes) {
    try {
      await fetchWithRetry(`${TT_BASE}/notes`, {
        method: 'POST', headers: ttHeaders(apiKey),
        body: JSON.stringify({ data: { type: 'notes', attributes: { body: fullNotes }, relationships: { candidate: { data: { type: 'candidates', id: String(cId) } } } } })
      });
    } catch (e) {}
  }

  // кастомне поле telegram — один блок, охоплює username і tgLink
  if (cId && effectiveTgLink) {
    try {
      const fields = await getCustomFields(apiKey);
      const tgField = fields.find(f => {
        const apiName = (f.attributes?.['api-name'] || '').toLowerCase();
        const name    = (f.attributes?.['name']     || '').toLowerCase();
        return apiName === 'telegram' || name === 'telegram';
      });
      if (tgField) await setCustomFieldValue(cId, tgField.id, effectiveTgLink, apiKey);
    } catch (e) {}
  }

  return { candidateId: cId, url: `https://app.teamtailor.com/candidates/${cId}` };
}

// ── Клавіатури ──────────────────────────────────────────────
const mainKeyboard = () => ({ reply_markup: JSON.stringify({
  keyboard: [
    ['💼 Вакансія', '📍 Локація'],
    ['🏢 Відділ', '👤 Роль'],
    ['📋 Налаштування', '❓ Допомога']
  ],
  resize_keyboard: true
})});

const recruiterKeyboard = () => ({ reply_markup: JSON.stringify({
  keyboard: RECRUITER_TAGS.map(t => [{ text: t }]),
  resize_keyboard: true,
  one_time_keyboard: true
})});

const listKeyboard = (items, skipText) => ({ reply_markup: JSON.stringify({
  keyboard: [
    ...items.map(i => [{ text: `${i.attributes?.name || i.attributes?.title || 'Без назви'} · ${i.id}` }]),
    [{ text: skipText }]
  ],
  resize_keyboard: true,
  one_time_keyboard: true
})});

const confirmKeyboard = () => ({ reply_markup: JSON.stringify({
  keyboard: [
    ['✅ Підтвердити імпорт'],
    ["✏️ Ім'я", '📱 Телефон'],
    ['📧 Email', '🏷️ Теги'],
    ['📄 Резюме', '💬 Коментар'],
    ['⚙️ Змінити вакансію/локацію'],
    ['❌ Скасувати']
  ],
  resize_keyboard: true,
  one_time_keyboard: true
})});

const settingsKeyboard = () => ({ reply_markup: JSON.stringify({
  keyboard: [
    ['💼 Вакансія', '📍 Локація'],
    ['🏢 Відділ', '👤 Роль'],
    ['↩️ Назад до картки']
  ],
  resize_keyboard: true,
  one_time_keyboard: true
})});

const tagsKeyboard = (selectedTags) => {
  const rows = [];
  for (let i = 0; i < FIXED_TAGS.length; i += 2) {
    rows.push(FIXED_TAGS.slice(i, i + 2).map(t => ({ text: `${selectedTags.includes(t) ? '✅ ' : ''}${t}` })));
  }
  rows.push([{ text: '✔️ Готово' }]);
  return { reply_markup: JSON.stringify({ keyboard: rows, resize_keyboard: true }) };
};

const resumeKeyboard = () => ({ reply_markup: JSON.stringify({
  keyboard: [['❌ Без резюме'], ['🔗 Вказати URL резюме']],
  resize_keyboard: true,
  one_time_keyboard: true
})});

const cancelKeyboard = () => ({ reply_markup: JSON.stringify({
  keyboard: [['❌ Скасувати']],
  resize_keyboard: true,
  one_time_keyboard: true
})});

// ── Helpers ──────────────────────────────────────────────────
function dupeMessage(dupe) {
  return `🚨 *Кандидат вже є в базі!*\n\nІм'я: ${dupe.name}\n[👉 Відкрити профіль в Teamtailor](${dupe.url})\n\nВсе одно додати?`;
}

function extractFromMessage(msg, recruiterTag) {  const baseTags = ['telegram', ...(recruiterTag ? [recruiterTag] : [])];
  if (msg.contact) {    const username = msg.contact.username || '';
    const userId   = msg.contact.user_id  || '';
    const tgLink   = username ? `t.me/${username}` : userId ? `https://web.telegram.org/k/#${userId}` : '';
    return { firstName: msg.contact.first_name || '', lastName: msg.contact.last_name || '', phone: msg.contact.phone_number || '', username, tgLink, email: '', tags: baseTags };
  }
  if (msg.forward_from) {    const username = msg.forward_from.username || '';
    const userId   = msg.forward_from.id       || '';
    const tgLink   = username ? `t.me/${username}` : userId ? `https://web.telegram.org/k/#${userId}` : '';
    return { firstName: msg.forward_from.first_name || '', lastName: msg.forward_from.last_name || '', phone: '', username, tgLink, email: '', tags: baseTags };
  }
  if (msg.forward_sender_name) {    const p = msg.forward_sender_name.split(' ');
    return { firstName: p[0] || '', lastName: p.slice(1).join(' ') || '', phone: '', username: '', tgLink: '', email: '', tags: baseTags };
  }  return null;
}

function parseAddCommand(text, recruiterTag) {
  const parts = text.replace('/add', '').trim().split(/\s+/);
  let firstName = '', lastName = '', username = '', phone = '', email = '';
  for (const p of parts) {
    if (p.startsWith('@')) username = p.replace('@', '');
    else if (/^\+?\d{7,}$/.test(p)) phone = p;
    else if (p.includes('@') && p.includes('.')) email = p;
    else if (!firstName) firstName = p;
    else if (!lastName) lastName = p;
  }
  return { firstName, lastName, username, phone, email, tgLink: '', tags: ['telegram', ...(recruiterTag ? [recruiterTag] : [])] };
}

function candidatePreview(c, s) {
  const tags   = c.tags && c.tags.length ? c.tags.join(', ') : '—';
  const tgShow = c.tgLink || (c.username ? `t.me/${c.username}` : '—');
  const nameDisplay = `${c.firstName} ${c.lastName}`.trim() || (c.username ? `@${c.username}` : 'Невідомо');
  return [
    `👤 *Картка кандидата:*\n`,
    `Ім'я: *${nameDisplay}*`,
    `Телефон: ${c.phone || '—'}`,
    `Email: ${c.email || '—'}`,
    `Telegram: ${tgShow}`,
    `Вакансія: ${s.jobTitle || '—'}`,
    `Локація: ${s.locationTitle || '—'}`,
    `Відділ: ${s.departmentTitle || '—'}`,
    `Роль: ${s.roleTitle || '—'}`,
    `Теги: ${tags}`,
    `Резюме: ${c.resumeUrl ? '🔗 URL' : c.resumeFileId ? '📄 PDF' : '—'}`,
    `Коментар: ${c.comment || '—'}`,
    `\nВсе вірно?`
  ].join('\n');
}

function currentSettings(s) {
  return `*⚙️ Налаштування:*\n\n` +
    `🏷️ Мій тег: ${s.recruiterTag || 'не вибрано'}\n` +
    `💼 Вакансія: ${s.jobTitle || 'не вибрана'}\n` +
    `📍 Локація: ${s.locationTitle || 'не вибрана'}\n` +
    `🏢 Відділ: ${s.departmentTitle || 'не вибраний'}\n` +
    `👤 Роль: ${s.roleTitle || 'не вибрана'}`;
}

// ════════════════════════════════════════════════════════════
// ГОЛОВНИЙ ОБРОБНИК
// ════════════════════════════════════════════════════════════
async function handleUpdate(update, env) {
  const msg = update.message || update.edited_message;
  if (!msg) return;
  const chatId = msg.chat.id;
  const userId = msg.from?.id;
  const text   = msg.text || '';
  const token  = env.TELEGRAM_TOKEN;
  const apiKey = env.TT_API_KEY;
  const kv     = env.SESSIONS;

  // FULL DEBUG

  const allowed = (env.ALLOWED_USERS || '').split(',').map(s => s.trim()).filter(Boolean);
  if (allowed.length && !allowed.includes(String(userId))) return sendMessage(chatId, '⛔ Доступ заборонено.', {}, token);

  const session = await getSession(userId, kv);

  if (text === '/start') {
    const fresh = defaultSession();
    fresh.recruiterTag = session.recruiterTag || null;
    await saveSession(userId, fresh, kv);
    if (!fresh.recruiterTag) {
      fresh.awaitingRecruiterTag = true;
      await saveSession(userId, fresh, kv);
      return sendMessage(chatId, `👋 Привіт, *${msg.from.first_name}*!\n\nСпочатку вибери свій тег — він буде автоматично додаватись до кожного кандидата:`, recruiterKeyboard(), token);
    }
    return sendMessage(chatId,
      `👋 Привіт, *${msg.from.first_name}*!\n\nТвій тег: *${fresh.recruiterTag}*\n\n*Як користуватись:*\n1️⃣ Налаштуй вакансію/локацію/відділ (необов'язково)\n2️⃣ Перешли контакт, повідомлення або надішли \`@username\`\n3️⃣ Відредагуй картку за потреби\n4️⃣ Підтверди імпорт`,
      mainKeyboard(), token
    );
  }

  if (session.awaitingRecruiterTag) {
    if (RECRUITER_TAGS.includes(text)) {
      session.recruiterTag = text;
      session.awaitingRecruiterTag = false;
      await saveSession(userId, session, kv);
      return sendMessage(chatId,
        `✅ Твій тег: *${text}*\n\nТепер можеш починати!\n\n*Як користуватись:*\n1️⃣ Налаштуй вакансію/локацію/відділ (необов'язково)\n2️⃣ Перешли контакт, повідомлення або надішли \`@username\`\n3️⃣ Відредагуй картку за потреби\n4️⃣ Підтверди імпорт`,
        mainKeyboard(), token
      );
    }
    return sendMessage(chatId, '⚠️ Вибери свій тег зі списку:', recruiterKeyboard(), token);
  }

  if (text === '/mytag') {
    session.awaitingRecruiterTag = true;
    await saveSession(userId, session, kv);
    return sendMessage(chatId, `🏷️ Поточний тег: *${session.recruiterTag || 'не вибрано'}*\n\nВибери новий:`, recruiterKeyboard(), token);
  }

  if (text === '/help' || text === '❓ Допомога') {
    return sendMessage(chatId,
      `*📖 Інструкція:*\n\n*Варіант 1 — Поділитись контактом:*\nПрофіль → ⋮ → "Поділитись контактом" → перешли боту\n\n*Варіант 2 — Переслати повідомлення:*\nЗатримай → "Переслати" → вибери бота\n\n*Варіант 3 — Надіслати @username:*\nПросто надішли \`@username\` кандидата\n\n*Варіант 4 — Вручну:*\n\`/add Ім'я Прізвище @username +380XX\`\n\n*/mytag* — змінити свій тег рекрутера`,
      mainKeyboard(), token
    );
  }

  if (text === '📋 Налаштування') {
    return sendMessage(chatId, currentSettings(session), mainKeyboard(), token);
  }

  if (text === '💼 Вакансія') {
    const wait = await sendMessage(chatId, '⏳ Завантажую вакансії...', {}, token);
    const jobs = await getJobs(apiKey);
    await deleteMessage(chatId, wait.result?.message_id, token);
    if (!jobs.length) return sendMessage(chatId, '❌ Немає вакансій.', mainKeyboard(), token);
    session.awaitingJob = true;
    await saveSession(userId, session, kv);
    return sendMessage(chatId, '💼 Вибери вакансію:', listKeyboard(jobs.map(j => ({ id: j.id, attributes: { name: j.attributes?.['internal-name'] || j.attributes?.title || 'Без назви' } })), '❌ Без вакансії'), token);
  }

  if (text === '📍 Локація') {
    const wait = await sendMessage(chatId, '⏳ Завантажую локації...', {}, token);
    const locs = await getLocations(apiKey);
    await deleteMessage(chatId, wait.result?.message_id, token);
    if (!locs.length) return sendMessage(chatId, '❌ Немає локацій.', mainKeyboard(), token);
    session.awaitingLocation = true;
    await saveSession(userId, session, kv);
    return sendMessage(chatId, '📍 Вибери локацію:', listKeyboard(locs, '❌ Без локації'), token);
  }

  if (text === '🏢 Відділ') {
    const wait = await sendMessage(chatId, '⏳ Завантажую відділи...', {}, token);
    const depts = await getDepartments(apiKey);
    await deleteMessage(chatId, wait.result?.message_id, token);
    if (!depts.length) return sendMessage(chatId, '❌ Немає відділів.', mainKeyboard(), token);
    session.awaitingDepartment = true;
    await saveSession(userId, session, kv);
    return sendMessage(chatId, '🏢 Вибери відділ:', listKeyboard(depts, '❌ Без відділу'), token);
  }

  if (text === '👤 Роль') {
    const wait = await sendMessage(chatId, '⏳ Завантажую ролі...', {}, token);
    const roles = await getRoles(apiKey);
    await deleteMessage(chatId, wait.result?.message_id, token);
    if (!roles.length) return sendMessage(chatId, '❌ Немає ролей.', mainKeyboard(), token);
    session.awaitingRole = true;
    await saveSession(userId, session, kv);
    return sendMessage(chatId, '👤 Вибери роль:', listKeyboard(roles, '❌ Без ролі'), token);
  }

  if (session.awaitingJob) {
    session.awaitingJob = false;
    if (!text.startsWith('❌')) { const m = text.match(/·\s*(\d+)$/); if (m) { session.jobId = m[1]; session.jobTitle = text.replace(/·\s*\d+$/, '').trim(); } }
    else { session.jobId = null; session.jobTitle = null; }
    await saveSession(userId, session, kv);
    await sendMessage(chatId, session.jobId ? `✅ Вакансія: *${session.jobTitle}*` : '✅ Без вакансії.', {}, token);
    if (session.pendingCandidate) return sendMessage(chatId, candidatePreview(session.pendingCandidate, session), confirmKeyboard(), token);
    return sendMessage(chatId, currentSettings(session), mainKeyboard(), token);
  }

  if (session.awaitingLocation) {
    session.awaitingLocation = false;
    if (!text.startsWith('❌')) { const m = text.match(/·\s*(\d+)$/); if (m) { session.locationId = m[1]; session.locationTitle = text.replace(/·\s*\d+$/, '').trim(); } }
    else { session.locationId = null; session.locationTitle = null; }
    await saveSession(userId, session, kv);
    await sendMessage(chatId, session.locationId ? `✅ Локація: *${session.locationTitle}*` : '✅ Без локації.', {}, token);
    if (session.pendingCandidate) return sendMessage(chatId, candidatePreview(session.pendingCandidate, session), confirmKeyboard(), token);
    return sendMessage(chatId, currentSettings(session), mainKeyboard(), token);
  }

  if (session.awaitingDepartment) {
    session.awaitingDepartment = false;
    if (!text.startsWith('❌')) { const m = text.match(/·\s*(\d+)$/); if (m) { session.departmentId = m[1]; session.departmentTitle = text.replace(/·\s*\d+$/, '').trim(); } }
    else { session.departmentId = null; session.departmentTitle = null; }
    await saveSession(userId, session, kv);
    await sendMessage(chatId, session.departmentId ? `✅ Відділ: *${session.departmentTitle}*` : '✅ Без відділу.', {}, token);
    if (session.pendingCandidate) return sendMessage(chatId, candidatePreview(session.pendingCandidate, session), confirmKeyboard(), token);
    return sendMessage(chatId, currentSettings(session), mainKeyboard(), token);
  }

  if (session.awaitingRole) {
    session.awaitingRole = false;
    if (!text.startsWith('❌')) { const m = text.match(/·\s*(\d+)$/); if (m) { session.roleId = m[1]; session.roleTitle = text.replace(/·\s*\d+$/, '').trim(); } }
    else { session.roleId = null; session.roleTitle = null; }
    await saveSession(userId, session, kv);
    await sendMessage(chatId, session.roleId ? `✅ Роль: *${session.roleTitle}*` : '✅ Без ролі.', {}, token);
    if (session.pendingCandidate) return sendMessage(chatId, candidatePreview(session.pendingCandidate, session), confirmKeyboard(), token);
    return sendMessage(chatId, currentSettings(session), mainKeyboard(), token);
  }

  if (session.awaitingFirstName) {
    session.awaitingFirstName = false;
    if (text !== '❌ Скасувати' && session.pendingCandidate) {
      const parts = text.trim().split(/\s+/);
      session.pendingCandidate.firstName = parts[0] || '';
      if (parts.length > 1) session.pendingCandidate.lastName = parts.slice(1).join(' ');
    }
    await saveSession(userId, session, kv);
    return sendMessage(chatId, candidatePreview(session.pendingCandidate, session), confirmKeyboard(), token);
  }

  if (session.awaitingPhone) {
    session.awaitingPhone = false;
    if (text !== '❌ Скасувати' && session.pendingCandidate) {
      const digits = text.replace(/[^0-9]/g, '');
      if (digits.length >= 7) session.pendingCandidate.phone = text.trim();
    }
    await saveSession(userId, session, kv);
    return sendMessage(chatId, candidatePreview(session.pendingCandidate, session), confirmKeyboard(), token);
  }

  if (session.awaitingEmail) {
    session.awaitingEmail = false;
    if (text !== '❌ Скасувати' && session.pendingCandidate && text.includes('@')) {
      session.pendingCandidate.email = text.trim().toLowerCase();
    }
    await saveSession(userId, session, kv);
    return sendMessage(chatId, candidatePreview(session.pendingCandidate, session), confirmKeyboard(), token);
  }

  if (session.awaitingComment) {
    session.awaitingComment = false;
    if (text !== '❌ Скасувати' && session.pendingCandidate) session.pendingCandidate.comment = text;
    await saveSession(userId, session, kv);
    return sendMessage(chatId, candidatePreview(session.pendingCandidate, session), confirmKeyboard(), token);
  }

  if (session.awaitingResumeUrl) {
    session.awaitingResumeUrl = false;
    if (text === '🔗 Вказати URL резюме') {
      session.awaitingResumeUrl = true;
      await saveSession(userId, session, kv);
      return sendMessage(chatId, '🔗 Вкажи пряме посилання на резюме:', cancelKeyboard(), token);
    } else if (/^https?:\/\//i.test(text) && session.pendingCandidate) {
      session.pendingCandidate.resumeUrl = text;
    }
    await saveSession(userId, session, kv);
    return sendMessage(chatId, candidatePreview(session.pendingCandidate, session), confirmKeyboard(), token);
  }

  if (session.awaitingTags) {
    if (text === '✔️ Готово') {
      session.awaitingTags = false;
      await saveSession(userId, session, kv);
      return sendMessage(chatId, candidatePreview(session.pendingCandidate, session), confirmKeyboard(), token);
    }
    const cleanTag = text.replace(/^✅ /, '');
    if (FIXED_TAGS.includes(cleanTag) && session.pendingCandidate) {
      const tags = session.pendingCandidate.tags || [];
      session.pendingCandidate.tags = tags.includes(cleanTag) ? tags.filter(t => t !== cleanTag) : [...tags, cleanTag];
      await saveSession(userId, session, kv);
      const selected = session.pendingCandidate.tags;
      return sendMessage(chatId, `🏷️ *Вибери теги:*\n\nВибрано: ${selected.length ? selected.join(', ') : 'жодного'}\n\nНатисни ✔️ Готово коли закінчиш.`, tagsKeyboard(selected), token);
    }
    return;
  }

  if (msg.document && session.pendingCandidate) {
    const doc = msg.document;
    if (doc.mime_type === 'application/pdf' || doc.file_name?.endsWith('.pdf')) {
      session.pendingCandidate.resumeFileId   = doc.file_id;
      session.pendingCandidate.resumeFileName = doc.file_name || 'resume.pdf';
      await saveSession(userId, session, kv);
      return sendMessage(chatId, `📄 PDF: *${doc.file_name || 'resume.pdf'}* отримано.`, confirmKeyboard(), token);
    }
  }

  if (text === "✏️ Ім'я") {
    if (!session.pendingCandidate) return sendMessage(chatId, '⚠️ Спочатку вибери кандидата.', mainKeyboard(), token);
    session.awaitingFirstName = true;
    await saveSession(userId, session, kv);
    return sendMessage(chatId, `✏️ Введи ім'я та прізвище:\n\nПоточне: *${`${session.pendingCandidate.firstName} ${session.pendingCandidate.lastName}`.trim() || '—'}*`, cancelKeyboard(), token);
  }

  if (text === '📱 Телефон') {
    if (!session.pendingCandidate) return sendMessage(chatId, '⚠️ Спочатку вибери кандидата.', mainKeyboard(), token);
    session.awaitingPhone = true;
    await saveSession(userId, session, kv);
    return sendMessage(chatId, `📱 Введи номер телефону:\n\nПоточний: *${session.pendingCandidate.phone || '—'}*`, cancelKeyboard(), token);
  }

  if (text === '📧 Email') {
    if (!session.pendingCandidate) return sendMessage(chatId, '⚠️ Спочатку вибери кандидата.', mainKeyboard(), token);
    session.awaitingEmail = true;
    await saveSession(userId, session, kv);
    return sendMessage(chatId, `📧 Введи email:\n\nПоточний: *${session.pendingCandidate.email || '—'}*`, cancelKeyboard(), token);
  }

  if (text === '🏷️ Теги') {
    if (!session.pendingCandidate) return sendMessage(chatId, '⚠️ Спочатку вибери кандидата.', mainKeyboard(), token);
    session.awaitingTags = true;
    if (!session.pendingCandidate.tags) session.pendingCandidate.tags = ['telegram'];
    await saveSession(userId, session, kv);
    return sendMessage(chatId, `🏷️ *Вибери теги:*\n\nВибрано: ${session.pendingCandidate.tags.join(', ')}\n\nНатисни тег щоб вибрати/зняти. ✔️ Готово — зберегти.`, tagsKeyboard(session.pendingCandidate.tags), token);
  }

  if (text === '⚙️ Змінити вакансію/локацію') {
    if (!session.pendingCandidate) return sendMessage(chatId, '⚠️ Спочатку вибери кандидата.', mainKeyboard(), token);
    return sendMessage(chatId,
      `⚙️ *Поточні налаштування:*
💼 Вакансія: ${session.jobTitle || '—'}
📍 Локація: ${session.locationTitle || '—'}
🏢 Відділ: ${session.departmentTitle || '—'}
👤 Роль: ${session.roleTitle || '—'}

Вибери що змінити:`,
      settingsKeyboard(), token
    );
  }

  if (text === '↩️ Назад до картки') {
    if (!session.pendingCandidate) return sendMessage(chatId, '⚠️ Спочатку вибери кандидата.', mainKeyboard(), token);
    return sendMessage(chatId, candidatePreview(session.pendingCandidate, session), confirmKeyboard(), token);
  }

  if (text === '📄 Резюме') {
    if (!session.pendingCandidate) return sendMessage(chatId, '⚠️ Спочатку вибери кандидата.', mainKeyboard(), token);
    session.awaitingResumeUrl = true;
    await saveSession(userId, session, kv);
    return sendMessage(chatId, '📄 Надішли PDF або вкажи URL:', resumeKeyboard(), token);
  }

  if (text === '💬 Коментар') {
    if (!session.pendingCandidate) return sendMessage(chatId, '⚠️ Спочатку вибери кандидата.', mainKeyboard(), token);
    session.awaitingComment = true;
    await saveSession(userId, session, kv);
    return sendMessage(chatId, `💬 Напиши коментар:\n\nПоточний: *${session.pendingCandidate.comment || '—'}*`, cancelKeyboard(), token);
  }

  if (text === '✅ Підтвердити імпорт') {
    if (!session.pendingCandidate) return sendMessage(chatId, '⚠️ Немає кандидата.', mainKeyboard(), token);
    const wait = await sendMessage(chatId, '⏳ Імпортую в Teamtailor...', {}, token);
    try {
      let resumeUrl = session.pendingCandidate.resumeUrl || null;
      if (!resumeUrl && session.pendingCandidate.resumeFileId) {
        const uploaded = await uploadResumePdf(session.pendingCandidate.resumeFileId, session.pendingCandidate.firstName, session.pendingCandidate.lastName, token, apiKey);
        if (uploaded) resumeUrl = uploaded;
      }
      const candidateToSend = { ...session.pendingCandidate };
      if (!candidateToSend.firstName && candidateToSend.username) candidateToSend.firstName = candidateToSend.username;
      const result = await createCandidate({ ...candidateToSend, resumeUrl, jobId: session.jobId, locationId: session.locationId, departmentId: session.departmentId, roleId: session.roleId }, apiKey);
      session.pendingCandidate = null;
      session.awaitingComment = session.awaitingResumeUrl = session.awaitingPhone = false;
      session.awaitingEmail = session.awaitingFirstName = session.awaitingTags = false;
      session.awaitingJob = session.awaitingLocation = session.awaitingDepartment = session.awaitingRole = false;
      await saveSession(userId, session, kv);
      await deleteMessage(chatId, wait.result?.message_id, token);
      return sendMessage(chatId, `✅ *Кандидат доданий в Teamtailor!*\n\nID: ${result.candidateId}\n[👉 Відкрити профіль](${result.url})`, mainKeyboard(), token);
    } catch (e) {
      await deleteMessage(chatId, wait.result?.message_id, token);
      return sendMessage(chatId, `❌ Помилка:\n${e.message}`, mainKeyboard(), token);
    }
  }

  if (text === '❌ Скасувати') {
    session.pendingCandidate = null;
    session.awaitingComment = session.awaitingResumeUrl = session.awaitingPhone = false;
    session.awaitingEmail = session.awaitingFirstName = session.awaitingTags = false;
    session.awaitingJob = session.awaitingLocation = session.awaitingDepartment = session.awaitingRole = false;
    await saveSession(userId, session, kv);
    return sendMessage(chatId, '↩️ Скасовано.', mainKeyboard(), token);
  }

  if (text.startsWith('/add ')) {
    const candidate = parseAddCommand(text, session.recruiterTag);
    session.pendingCandidate = candidate;
    await saveSession(userId, session, kv);
    const dupe = await checkDuplicate(candidate.phone, candidate.username, candidate.email, candidate.firstName, candidate.lastName, apiKey);
    if (dupe) return sendMessage(chatId, dupeMessage(dupe), confirmKeyboard(), token);
    return sendMessage(chatId, candidatePreview(candidate, session), confirmKeyboard(), token);
  }

  // Username detection: текст @username АБО mention entity
  const mentionEntity = (msg.entities || []).find(e => e.type === 'mention');
  const detectedUsername = mentionEntity
    ? text.substring(mentionEntity.offset + 1, mentionEntity.offset + mentionEntity.length).replace(/[^a-zA-Z0-9_]/g, '')
    : null;
  // Telegram username: 5-32 символи, літери/цифри/underscore
  const usernameMatch = text.trim().match(/^@([a-zA-Z0-9_]{5,32})/) || text.trim().match(/^https?:\/\/t\.me\/([a-zA-Z0-9_]{5,32})/);
  if (detectedUsername || usernameMatch) {
    let username = detectedUsername || usernameMatch[1];    // Прибрати всі non-ASCII символи (emoji, спецсимволи)
    username = username.replace(/[^a-zA-Z0-9_]/g, '').trim();    if (!username || username.length < 3) {      return sendMessage(chatId, '⚠️ Некоректний username. Має містити від 3 до 32 символів.', mainKeyboard(), token);
    }    const wait = await sendMessage(chatId, `⏳ Отримую інфо про @${username}...`, {}, token);
    const info = await getTgUserInfo(username, token);
    await deleteMessage(chatId, wait.result?.message_id, token);
    const baseTags = ['telegram', ...(session.recruiterTag ? [session.recruiterTag] : [])];
    const candidate = {
      firstName: info?.firstName || '',
      lastName:  info?.lastName  || '',
      phone: '', email: '',
      username: info?.username || username,
      tgLink: `t.me/${info?.username || username}`,
      tags: baseTags
    };
    session.pendingCandidate = candidate;
    await saveSession(userId, session, kv);
    const dupe = await checkDuplicate('', username, '', candidate.firstName, candidate.lastName, apiKey);
    if (dupe) return sendMessage(chatId, dupeMessage(dupe), confirmKeyboard(), token);
    return sendMessage(chatId, candidatePreview(candidate, session), confirmKeyboard(), token);
  }

  // Якщо надіслано просто номер телефону (не контакт)
  if (!msg.contact && /^[\+\d\s\-\(\)]{7,20}$/.test(text.trim())) {
    const phone = text.trim();
    const wait = await sendMessage(chatId, '⏳ Перевіряю номер...', {}, token);
    
    // Спробувати знайти username через getUserProfilePhotos (непрямий спосіб)
    // Telegram Bot API не дозволяє пошук по телефону напряму, тому просто створюємо з тим що є
    const baseTags = ['telegram', ...(session.recruiterTag ? [session.recruiterTag] : [])];
    const candidate = { 
      firstName: '', 
      lastName: '', 
      phone, 
      email: '', 
      username: '', 
      tgLink: '', 
      tags: baseTags 
    };
    
    await deleteMessage(chatId, wait.result?.message_id, token);
    session.pendingCandidate = candidate;
    await saveSession(userId, session, kv);
    
    const dupe = await checkDuplicate(phone, '', '', '', '', apiKey);
    if (dupe) return sendMessage(chatId, dupeMessage(dupe), confirmKeyboard(), token);
    return sendMessage(chatId, candidatePreview(candidate, session), confirmKeyboard(), token);
  }

  const candidate = extractFromMessage(msg, session.recruiterTag);
  if (candidate) {
    session.pendingCandidate = candidate;
    await saveSession(userId, session, kv);
    const dupe = await checkDuplicate(candidate.phone, candidate.username, candidate.email, candidate.firstName, candidate.lastName, apiKey);
    if (dupe) return sendMessage(chatId, dupeMessage(dupe), confirmKeyboard(), token);
    return sendMessage(chatId, candidatePreview(candidate, session), confirmKeyboard(), token);
  }

  const menuButtons = ['💼 Вакансія', '📍 Локація', '🏢 Відділ', '👤 Роль', '📋 Налаштування', '❓ Допомога', '✅ Підтвердити імпорт', '❌ Скасувати', '💬 Коментар', '📄 Резюме', "✏️ Ім'я", '📱 Телефон', '📧 Email', '🏷️ Теги', '✔️ Готово', '❌ Без резюме', '🔗 Вказати URL резюме', '⚙️ Змінити вакансію/локацію', '↩️ Назад до картки'];
  if (menuButtons.some(b => text.includes(b)) || text.startsWith('/')) return;
  return sendMessage(chatId, '📎 Перешли *контакт*, *повідомлення* або надішли `@username`,\nабо: `/add Ім\'я @username +380XX`', mainKeyboard(), token);
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === '/') return new Response('Agentify Bot — працює ✅', { status: 200 });
    if (url.pathname === '/webhook' && request.method === 'POST') {
      try { const update = await request.json(); await handleUpdate(update, env); } catch (e) { console.error('Webhook error:', e); }
      return new Response('OK', { status: 200 });
    }
    if (url.pathname === '/setup' && request.method === 'GET') {
      const token = env.TELEGRAM_TOKEN;
      const workerUrl = `https://${url.hostname}/webhook`;
      const resp = await fetch(`https://api.telegram.org/bot${token}/setWebhook?url=${workerUrl}`);
      const result = await resp.json();
      return new Response(JSON.stringify(result), { headers: { 'Content-Type': 'application/json' } });
    }
    return new Response('Not found', { status: 404 });
  }
};