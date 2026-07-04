# Agentify Telegram Bot

Telegram-бот на Cloudflare Workers для швидкого імпорту кандидатів у Teamtailor.

## Можливості

- Додавання кандидата через пересилання **контакту**
- Додавання кандидата через **пересилання повідомлення**
- Додавання кандидата через **@username**
- Додавання кандидата вручну командою `/add Ім'я @username +380XX`
- Додавання кандидата **тільки за номером телефону**
- Автоматична перевірка **дублів** (по телефону, email, Telegram username)
- Вибір вакансії, локації, відділу, ролі з Teamtailor перед імпортом
- Прикріплення тегів, коментаря, резюме (PDF або URL)
- Збереження Telegram-профілю в кастомне поле кандидата

## Стек

- Cloudflare Workers (serverless)
- Cloudflare KV (сесії користувачів)
- Telegram Bot API (webhook)
- Teamtailor API v1

## Встановлення

### 1. Встанови залежності

```bash
npm install
```

### 2. Створи KV namespace

```bash
npx wrangler kv namespace create "SESSIONS"
```

Скопіюй отриманий `id` у `wrangler.toml`.

### 3. Додай секрети

```bash
npx wrangler secret put TELEGRAM_TOKEN
npx wrangler secret put TT_API_KEY
```

- `TELEGRAM_TOKEN` — токен бота від [@BotFather](https://t.me/BotFather)
- `TT_API_KEY` — API-ключ Teamtailor (Settings → Integrations → API key)

### 4. Налаштуй дозволених користувачів (опційно)

У `wrangler.toml` в `[vars]` вкажи `ALLOWED_USERS` — список Telegram user ID через кому. Якщо залишити порожнім — доступ відкритий для всіх.

### 5. Задеплой

```bash
npx wrangler deploy
```

### 6. Встанови webhook

Відкрий у браузері (заміни на свій домен воркера):

```
https://<твій-воркер>.workers.dev/setup
```

Це автоматично зареєструє webhook в Telegram.

## Кастомне поле Teamtailor

Бот шукає кастомне поле з `api-name` або `name` рівним `telegram` (id визначається автоматично через API `/custom-fields`). Переконайся що таке поле створено в Teamtailor.

## Відомі обмеження

- Telegram Bot API **не підтримує пошук кандидатів за first-name/last-name/query** — пошук дублів працює тільки по телефону, email і Telegram username.
- Деякі **Telegram Premium акаунти** з нестандартними символами в username можуть не розпізнаватись через обмеження Telegram на пересилання/приватність. У такому разі використовуй `/add` або номер телефону напряму.
- Пошук дублів по Telegram username сканує до 100 сторінок кастомного поля (3000 записів). За потреби зміни ліміт `pages < 100` у функції `checkDuplicate`.

## Команди бота

| Команда | Опис |
|---|---|
| `/start` | Почати роботу, вибрати тег рекрутера |
| `/mytag` | Змінити свій тег рекрутера |
| `/help` | Інструкція користування |
| `/add Ім'я @username +380XX` | Додати кандидата вручну |

## Ліцензія

Внутрішній інструмент Agentify Ltd.
