# Настройка FHub Live 1.2.5

## Локальный тест

1. Установите Node.js 22, Docker, Supabase CLI и PostgreSQL client. Выполните `npm ci`, `npm test` и `npm run build:live`.
2. В корне ветки `fhub-live` выполните `supabase start -x edge-runtime,studio,mailpit,imgproxy,logflare,vector,supavisor,postgres-meta`. Этот запуск предназначен для локального стенда. Для автоматических проверок выполните команды ниже в Bash.

   ```bash
   set -a
   source <(supabase status -o env)
   set +a
   psql "$DB_URL" -f tests/fhub-access.sql
   node tests/fhub-services.cjs
   node tests/fhub-live-services.cjs
   ```

   Тест Live использует настоящие локальные JWT Auth, PostgreSQL и несколько HTTP-клиентов Yjs. Вызовы GitHub подменены детерминированным транспортом, который не создаёт веток в реальном репозитории.
3. Для ручной проверки укажите локальное подключение по [FHUB_SETUP.md](FHUB_SETUP.md) и настройте GitHub App по [FHUB_GITHUB_SETUP.md](FHUB_GITHUB_SETUP.md). Для запуска Edge локально используйте `supabase functions serve fhub-github --env-file /безопасный/путь/live.env --no-verify-jwt`. Запустите лаунчер командой `npm start -- --profile=LiveOwner` и второй профиль командой `npm start -- --profile=LiveDeveloper`. Используйте разные аккаунты FHub и GitHub или отдельные компьютеры. Войдите в FHub, выберите проект и репозиторий, создайте сессию владельцем и присоединитесь остальными. Откройте один файл, внесите одновременные правки, проверьте сходимость, курсоры, смену файла, отключение сети и перезапуск. Проверьте наблюдателя и отзыв проектного и GitHub-доступа по отдельности.
4. На Windows `npm run build` создаёт NSIS в `dist`. Архив тестового установщика также публикует workflow FHub checks для ветки `fhub-live`.

## Рабочий проект и откат

После ручной приёмки и согласования владельцем сделайте резервную копию существующего Supabase `bvnbqjhgnlvthkluddfj`. Убедитесь, что миграция GitHub 1.2.4 уже внесена. Выполните `supabase link --project-ref bvnbqjhgnlvthkluddfj` и `supabase db push --dry-run`. В ожидаемом списке для этой версии должна быть `20261205081558_fhub_live.sql`. После сверки примените согласованную миграцию через `supabase db push` и разверните `supabase functions deploy fhub-github --project-ref bvnbqjhgnlvthkluddfj --no-verify-jwt`. Функция проверяет JWT через Auth API и использует существующие секреты 1.2.4. Для Live дополнительных облачных ключей не требуется.

Для отката верните функцию и лаунчер к 1.2.4. Сохраните новые таблицы и резервную копию с черновиками до решения владельца о сроке хранения. При переносе на self-hosted нужны прежние маршруты Auth, REST и Edge, служебные переменные Supabase и секреты GitHub App. Следуйте также [FHUB_MIGRATION.md](FHUB_MIGRATION.md).
