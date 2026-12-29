# soundwave для Windows

**soundwave** — независимый плеер SoundCloud для Windows x64. Слушайте музыку из своей библиотеки, открывайте новых исполнителей в «Моей волне» и приглашайте друзей в комнаты.

**[Скачать установщик 0.12.16](https://github.com/deadexpensive-oss/soundcloud-rust-desktop/releases/download/v0.12.16/soundwave-0.12.16-Setup-x64.exe)** · [Скачать ZIP](https://github.com/deadexpensive-oss/soundcloud-rust-desktop/releases/download/v0.12.16/soundwave-0.12.16-Windows-x64.zip) · [Что нового](https://github.com/deadexpensive-oss/soundcloud-rust-desktop/releases/latest)

## Как начать

1. Установите плеер или распакуйте ZIP целиком и запустите `soundwave.exe`. При обновлении закройте запущенный плеер через значок в трее.
2. Войдите в soundwave или создайте аккаунт и подтвердите почту. Если письма с кодом нет во входящих, проверьте папку «Спам».
3. Выберите «Войти в SoundCloud» и подтвердите привязку в браузере. В «Медиатеке» появятся лайки, плейлисты и подписки.

## Возможности

- **Моя волна** подбирает музыку с учётом лайков и плейлистов. Выберите настроение и жанр или включите «Больше открытий». Пункт «Не интересно» в меню трека исключает его из рекомендаций.
- **Слушать вместе** позволяет создать комнату и поделиться ссылкой или кодом. В открытую комнату друзья ведущего могут войти без кода. [Открыть приглашение](https://deadexpensive-oss.github.io/soundcloud-rust-desktop/) · [Как работают ссылки](LINKS.md)
- **Сообщения** открываются кнопкой справа от поиска. Здесь можно найти друга по нику и поделиться треком. Перед сменой компьютера сохраните личный код восстановления в надёжном месте.
- **Перенос плейлистов** находится в настройках. Вставьте список треков или откройте файл, проверьте совпадения и подтвердите создание плейлиста в SoundCloud.
- **Переходы между треками** настраиваются в разделе «Аудио». [Пресеты и длительность](MIX.md)
- **Discord** настраивается в разделе «Интеграции». Можно выбрать изображение, порядок строк и отображение прогресса трека.

Если музыка или библиотека не загружается, откройте «Настройки → Прокси» и нажмите «Проверить». Плеер покажет результаты для аккаунта soundwave и каталога SoundCloud отдельно.

## Сборка клиента

Здесь опубликован исходный код настольного клиента 0.12.16. Для входа в аккаунт soundwave, комнат и сообщений используйте готовый выпуск. Серверные компоненты и параметры официального развёртывания в репозиторий не входят.

Для самостоятельной сборки под Windows x64 нужны Rust, компилятор C и Windows SDK либо MinGW-w64. Клиент использует Tao, Direct2D, DirectWrite, Taffy и встроенный QuickJS. Сгенерированные ресурсы уже находятся в `src/native/generated`.

~~~powershell
$env:RUST_MIN_STACK = '8388608'
cargo test --locked -- --test-threads=1
cargo build --release --locked
.\target\release\soundwave-native.exe
~~~

Для самостоятельного подключения к SoundCloud зарегистрируйте [своё приложение](https://developers.soundcloud.com/docs/api/register-app). Укажите локальный адрес возврата `http://127.0.0.1:8765/callback` и запустите `soundwave-native.exe --configure`. Вводите реквизиты только в локальном окне настройки. Для Discord можно указать собственный Application ID в настройках клиента.

После изменения ресурсов интерфейса пересоберите их и запустите тесты с Node.js 24 или новее.

~~~powershell
npm ci --prefix tools --ignore-scripts
node tools/generate.mjs
node --test --test-concurrency=1 tests/*.test.mjs
~~~

## Лицензии

- [Исходный код клиента, MIT](LICENSE)
- [Manrope, SIL Open Font License](src/assets/Manrope-OFL.txt)
- [Phosphor Icons, MIT](src/assets/settings/LICENSE.txt)
- [Уведомления о сторонних компонентах интерфейса](src/native/generated/THIRD-PARTY.txt)

[Логотип SoundCloud](https://developers.soundcloud.com/docs/api/buttons-logos#assets-for-attributing-soundcloud-users-and-data) обозначает источник аудио.

[Поддержать проект](https://donatepay.ru/don/dead_exp)
