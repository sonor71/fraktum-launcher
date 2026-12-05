# Подключение GitHub к FHub 1.2.4

Интеграция использует GitHub App и существующий Supabase лаунчера `bvnbqjhgnlvthkluddfj`. Установка приложения и вход сотрудника в GitHub необходимы даже при наличии роли в FHub.

## GitHub App

1. В GitHub откройте **Settings → Developer settings → GitHub Apps → New GitHub App** на аккаунте или в организации студии. Укажите название и страницу проекта. Для desktop-входа включите **Enable Device Flow** и оставьте токены с ограниченным сроком действия. Скопируйте **Client ID**, затем создайте **Client secret**. Приватный ключ установки для этой архитектуры не требуется.
2. Задайте права репозиториев **Metadata: Read**, **Contents: Read and write**, **Pull requests: Read and write**, **Checks: Read**, **Commit statuses: Read**. С этими правами запись используется для создания веток и Pull Requests. GitHub-роль пользователя и роль FHub по-прежнему проверяются. Если студии нужен режим чтения, задайте Contents и Pull requests как Read, а запись будет отклоняться GitHub.
3. Установите приложение у владельца или в организации и выберите нужные репозитории. Для публичных репозиториев сторонних владельцев требуется доступная пользователю установка приложения на эти репозитории. Согласуйте SSO и разрешение установки с администратором организации, если этого требует GitHub.

## Supabase

1. Проверьте уже применённые миграции по [FHUB_SHARED_AUTH.md](FHUB_SHARED_AUTH.md). На изолированном стенде примените существующие миграции и затем `20261205074906_fhub_github.sql`. Перед продом сделайте резервную копию и просмотрите только новую миграцию через `supabase db push --dry-run`. Если история старых миграций на сервере отличается от Git, сначала сверяйте её со схемой и согласуйте способ учёта. Локальная настройка тестового Supabase не меняет исходный проект.
2. Сгенерируйте отдельный случайный ключ подписи, например `openssl rand -hex 32`. Храните секреты на сервере. Пример использует временный файл вне репозитория с минимальными правами доступа.

   ```dotenv
   FHUB_GITHUB_CLIENT_ID=<Client-ID>
   FHUB_GITHUB_CLIENT_SECRET=<Client-secret>
   FHUB_GITHUB_SESSION_KEY=<случайный-ключ>
   FHUB_GITHUB_WEBHOOK_SECRET=<отдельный-случайный-ключ-если-нужен-webhook>
   ```

   ```bash
   supabase secrets set --project-ref bvnbqjhgnlvthkluddfj --env-file /secure/fhub-github.env
   supabase functions deploy fhub-github --project-ref bvnbqjhgnlvthkluddfj --no-verify-jwt
   ```

   Выполняйте эти команды на рабочем проекте после проверки стенда. Функция проверяет JWT через Auth API и членство FHub на каждом запросе. Служебный ключ Supabase предоставляется окружением Edge Functions. Для self-hosted используйте тот же маршрут `/functions/v1/fhub-github`, передайте `SUPABASE_URL`, `SUPABASE_ANON_KEY`, `SUPABASE_SERVICE_ROLE_KEY` и четыре значения конфигурации в Edge Runtime.
3. Для webhook задайте в GitHub App URL `https://bvnbqjhgnlvthkluddfj.supabase.co/functions/v1/fhub-github` и тот же `FHUB_GITHUB_WEBHOOK_SECRET`. Подпишитесь на **Push, Create, Pull request, Release**. Проверьте подписанный Ping и повторите одну доставку. Если webhook выключен, коммиты, Pull Requests и релизы собираются при синхронизации, а ветки, созданные вне FHub, видны в списке веток. Событие создания внешней ветки требует webhook.

## Лаунчер

Откройте **FHub → Репозитории → GitHub → Подключить GitHub**. Введите код устройства только на `github.com/login/device`, затем выберите установку и репозитории. Существующую ссылку из раздела «Хранилище FHub» можно использовать как подсказку для поиска. Для привязки и смены основной ветки FHub нужны права записи в проект. Основная ветка FHub задаёт стартовый вид и не изменяет настройку репозитория на GitHub.

Для локальной копии установите [Git](https://git-scm.com/downloads) и [VS Code](https://code.visualstudio.com/). Папка для клонирования должна быть пустой. Для обновления выберите ту же ветку, на которой находится локальная копия. При изменениях или расхождении Git предложит выполнить операцию вручную. Свои исходники открываются в отдельном профиле VS Code с выключенными автоматическими задачами.
