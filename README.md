# SoundCloud Desktop для Windows

Неофициальный клиент на Rust с поиском, списками треков, плейлистами и плеером в одном окне. В «Обзоре» можно выбрать живую подборку SoundCloud и включить трек. Избранное и плейлисты на ПК хранятся отдельно от аккаунта.

## Мой SoundCloud

После настройки API-приложения нажмите «Мой SoundCloud» → «Войти в SoundCloud». Страница входа откроется в браузере по умолчанию. В окне ожидания можно скопировать ссылку или отменить вход. После подтверждения приложение получает лайки, созданные и сохранённые плейлисты, историю, треки из подписок и свои загрузки. У истории действует ограничение SoundCloud до 25 последних треков. Большие списки открываются страницами.

Библиотека аккаунта читается из SoundCloud. Сердце и добавление в плейлист в строке трека управляют локальной медиатекой. Приватные треки остаются в библиотеке аккаунта. Плеер воспроизводит треки, доступные для встраивания.

### Настройка API

SoundCloud выдаёт Client ID и Client Secret зарегистрированному API-приложению. В инструкции по регистрации указан Artist Pro. Справочный центр также принимает заявки на рассмотрение через чат поддержки.

- [Заявка на доступ к публичному API](https://help.soundcloud.com/hc/en-us/articles/115003446727-SoundCloud-Public-APIs)
- [Регистрация API-приложения](https://developers.soundcloud.com/docs/api/register-app)

Укажите `http://127.0.0.1:8765/callback` как OAuth redirect URI в настройках API-приложения. Перед запуском клиента задайте Client ID и Client Secret в переменных окружения процесса `SOUNDCLOUD_CLIENT_ID` и `SOUNDCLOUD_CLIENT_SECRET`.

Ключи вводятся на локальном ПК. Токены входа шифруются средствами Windows для текущего пользователя. На время входа клиент принимает ответ браузера на loopback-адресе. После настройки ключа поиск охватывает каталог SoundCloud. До настройки он ищет по подборкам и локальной медиатеке.

## Сборка

Нужны актуальный стабильный Rust, Windows toolchain и Microsoft Edge WebView2 Runtime. Сборка проверена на Rust 1.100.1.

```powershell
cargo test --release --locked
cargo build --release --locked
.\target\release\soundcloud-desktop.exe
```

При сборке GNU разместите x64 WebView2Loader.dll из каталога сборки webview2-com-sys рядом с exe. Он включён в архив готовой Windows-версии.

- [Microsoft Edge WebView2 Runtime](https://developer.microsoft.com/microsoft-edge/webview2/)
- [Документация OAuth SoundCloud](https://developers.soundcloud.com/docs/api/guide#authentication)

Исходный код распространяется по [лицензии MIT](LICENSE).
