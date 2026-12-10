# Rust Desktop Player для Windows

Неофициальный клиент на Rust с поиском, списками треков, плейлистами и плеером в одном окне. Для воспроизведения укажите ключ SoundCloud API. Встроенный плеер поддерживает очередь, паузу, перемотку и громкость. В «Обзоре» есть живые подборки SoundCloud. Избранное и плейлисты на ПК хранятся отдельно от аккаунта.

## Мой SoundCloud

После настройки API-приложения нажмите «Мой SoundCloud» → «Войти в SoundCloud». Страница входа откроется в браузере по умолчанию. В окне ожидания можно скопировать ссылку или отменить вход. После подтверждения приложение получает лайки, созданные и сохранённые плейлисты, историю, треки из подписок и свои загрузки. У истории действует ограничение SoundCloud до 25 последних треков. Большие списки открываются страницами.

Кнопка «+» добавляет трек в ваш плейлист на SoundCloud. В том же окне можно создать новый приватный плейлист. Сердце сохраняет трек в избранное на ПК. Приложение скрывает отрывки и воспроизводит полные потоки HLS.

## Моя волна

Откройте «Моя волна» и нажмите «Включить волну». Плеер запрашивает у SoundCloud похожие треки по вашим лайкам, созданным и сохранённым плейлистам. Волна пропускает повторы по названию (в том числе перезаливы и версии вроде sped up), чередует исполнителей и заранее пополняет очередь. Когда исходные рекомендации заканчиваются, поиск продолжается по трекам волны.

### Настройка API

SoundCloud выдаёт Client ID и Client Secret зарегистрированному API-приложению. В инструкции по регистрации указан Artist Pro. Справочный центр также принимает заявки на рассмотрение через чат поддержки.

- [Заявка на доступ к публичному API](https://help.soundcloud.com/hc/en-us/articles/115003446727-SoundCloud-Public-APIs)
- [Регистрация API-приложения](https://developers.soundcloud.com/docs/api/register-app)

Укажите `http://127.0.0.1:8765/callback` как OAuth redirect URI в настройках API-приложения. Закройте клиент и запустите `configure-soundcloud.cmd` из архива сборки или `soundcloud-desktop.exe --configure` из терминала. Введите Client ID в поле имени, а Client Secret в поле пароля. После сохранения клиент запустится с этими реквизитами. При запуске из терминала можно также использовать переменные окружения процесса `SOUNDCLOUD_CLIENT_ID` и `SOUNDCLOUD_CLIENT_SECRET`.

Реквизиты API и токены входа шифруются средствами Windows и сохраняются в профиле текущего пользователя. Запросы к SoundCloud учитывают настройки прокси Windows. На время входа клиент принимает ответ браузера на loopback-адресе. После настройки ключа доступны подборки, поиск по каталогу и воспроизведение.

## Discord Rich Presence

Сборка с Application ID проекта включает RPC автоматически. Чтобы задать ID при сборке, установите переменную `RUST_PLAYER_DISCORD_APPLICATION_ID` перед запуском Cargo. В сборке из исходников без этого параметра можно указать публичный **Application ID** в меню «Discord RPC». Он доступен в разделе **General Information** вашего приложения в [Discord Developer Portal](https://discord.com/developers/applications).

Запустите настольный Discord и включите показ текущей активности в его настройках. В профиле будут видны название публичного трека, исполнитель, обложка и прогресс. На паузе карточка сохраняется с пометкой «На паузе». Отключить публикацию можно в меню «Discord RPC».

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

Встроенный [HLS.js 1.7.5](https://github.com/video-dev/hls.js/tree/v1.7.5) распространяется по [Apache 2.0](src/assets/Apache-2.0.txt). [Логотип SoundCloud](https://developers.soundcloud.com/docs/api/buttons-logos#assets-for-attributing-soundcloud-users-and-data) используется для указания источника аудио.
