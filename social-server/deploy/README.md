# Комнаты через интернет

Один процесс обслуживает аккаунты и комнаты. Все участники подключаются к одному HTTPS-адресу. Сервис хранит пользователей и сессии в SQLite. Состав комнаты, код и состояние плеера живут в памяти до выхода ведущего, истечения времени ожидания или перезапуска процесса. Соединения с каталогом и аудиопотоками SoundCloud остаются на клиентах. Внешний запрос сервера к SoundCloud нужен только при явной привязке профиля.

## Регистрация и привязка

Для регистрации запросите письмо через `POST /v1/registration-code`. Передайте `email`, `challenge`, `code`, `username` и `password` в `POST /v1/register`. Удалите старую настройку `SOUNDWAVE_SIGNUP_SHA256_FILE` и соответствующий `LoadCredential` из переопределений systemd, если они были добавлены отдельно. Код комнаты понадобится при присоединении к ней.

При `SOUNDWAVE_REQUIRE_LINK=1` сервер проверяет привязку SoundCloud перед операциями с комнатой. До привязки он отвечает `403 soundcloud_required`. При отвязке аккаунт выходит из комнаты. При самостоятельном запуске через Node.js укажите этот параметр явно.

## Отправка писем

Используйте выделенный аккаунт Gmail. Создайте проект Google Apps Script из [registration-mail.gs](registration-mail.gs). В закрытом проекте замените `REPLACE_WITH_SERVER_VERIFIER` на SHA-256 в нижнем регистре от случайного серверного ключа. Разверните веб-приложение с запуском от владельца и доступом к URL для всех. Скрипт проверяет ключ до отправки и принимает только один адрес и фиксированное письмо с кодом. Код проекта и права редактирования оставьте закрытыми. [MailApp](https://developers.google.com/apps-script/reference/mail/mail-app) требует разрешения отправлять почту. Учитывайте [квоты Google](https://developers.google.com/apps-script/guides/services/quotas).

Для первой настройки от root на самом сервере с systemd-creds создайте 32 случайных байта в base64url без заполнения и перевода строки. Команда ниже сохраняет зашифрованный ключ и выводит только проверочное значение для закрытого проекта. При переносе на другой VPS потребуется новый ключ и обновление проверочного значения.

```sh
umask 077
python3 - <<'PY'
import hashlib, pathlib, secrets, subprocess
target = pathlib.Path('/etc/soundwave-social/mail.cred')
if target.exists():
    raise SystemExit('Credential already exists')
key = secrets.token_urlsafe(32).encode('ascii')
subprocess.run(['systemd-creds', 'encrypt', '--with-key=host', '--name=mail.key', '-', str(target)], input=key, check=True)
print(hashlib.sha256(key).hexdigest())
PY
```

Если отправитель уже работает, обновите [текущее развёртывание](https://developers.google.com/apps-script/concepts/deployments) до новой версии скрипта перед обновлением сервера. Сохраните прежнее проверочное значение и адрес. Обработчик поддерживает отдельные шаблоны для регистрации и восстановления пароля. Старая версия скрипта не различает их.

Проверить оба шаблона без отправки писем можно из каталога службы с её переменными окружения. Вызовы ниже должны завершиться без ошибок. Они проверяют доступ, наличие квоты и поддержку нужного назначения. Доставку в конкретный ящик эта проверка не подтверждает.

```js
import {configuredMailer} from './mailer.mjs';
const send = configuredMailer(process.env);
await send({probe:true});
await send({probe:true, purpose:'recovery'});
```

В обычной конфигурации systemd передаёт расшифрованный файл через `SOUNDWAVE_MAIL_KEY_FILE`. Для запуска без systemd путь должен указывать на защищённый файл с ключом. Храните адреса, тела запросов и ключи вне журналов. Письмо и код видит сервис доставки. Доступ к почтовому ящику клиенту не требуется.

## Дополнительный режим по приглашениям

Только для закрытой регистрации укажите серверу `SOUNDWAVE_SIGNUP_SHA256_FILE` с путём к доступному службе хешу и соберите клиент с `SOUNDWAVE_INVITE_ONLY=1`. При использовании systemd можно передать файл через `LoadCredential`.

Храните код организатора у владельца. Он состоит из 18 случайных байтов в base64url без заполнения, всего 24 символа с учётом регистра. В защищённый файл `/etc/soundwave-social/signup.sha256` поместите только SHA-256 от ASCII-кода без перевода строки в виде 64 строчных шестнадцатеричных цифр. Код позволяет создать свой аккаунт. Административных прав он не даёт. Заменив хеш и перезапустив службу, можно отозвать код без сброса существующих аккаунтов.

В закрытом режиме для обоих запросов регистрации дополнительно требуется поле `invite`. Принимаются код организатора и код открытой комнаты со свободным местом. Подтверждение почты обязательно и в этом режиме. Не публикуйте приглашения.

## Файлы службы

Используйте системного пользователя и группу `soundwave-social` без входа в оболочку. Пример [soundwave-social.service](soundwave-social.service) предназначен для systemd с поддержкой LoadCredential. Потребуются следующие файлы.

| Путь | Назначение |
| --- | --- |
| `/opt/soundwave-social/runtime/node` | Проверенная версия Node.js LTS с node:sqlite и её библиотеки |
| `/opt/soundwave-social/current/` | Ссылка на каталог с accounts, admin, common, direct, mailer, message-store, rooms, runtime, server, service, soundcloud, subscriptions, verification, все с расширением .mjs |
| `/etc/soundwave-social/mail.cred` | Зашифрованный ключ отправителя для LoadCredentialEncrypted |
| `/etc/soundwave-social/mail.env` | Одна строка `SOUNDWAVE_MAIL_DEPLOYMENT=идентификатор` с идентификатором развёртывания между `/s/` и `/exec` в URL Google |
| `/etc/soundwave-social/listen.env` | Единственная переменная SOUNDWAVE_BIND с IPv4 сетевого интерфейса |
| `/etc/soundwave-social/server.key`, `server.crt` | Ключ TLS и сертификат с IP Address SAN, соответствующим адресу клиентов |
| `/etc/soundwave-social/signup.sha256` | Необязательный хеш кода организатора для регистрации по приглашению |
| `/var/lib/soundwave-social/users.sqlite` | Состояние аккаунтов. Каталог создаёт systemd с правами 0700 |
| `/var/lib/soundwave-social/users.sqlite.messages.key` | Ключ переписки. Создаётся при первом запуске чата. Владелец soundwave-social, права 0600 |

Код и исполняемые файлы принадлежат root. Каталог конфигурации доступен только root, файлы ключей имеют режим 0600. Не выдавайте процессу ключ центра сертификации. Системный менеджер передаёт службе только необходимые учётные данные. Откройте для клиентов только TCP 8443 этой службы. Серверу не нужен HTTP-порт или доверие к заголовкам прокси. Отдельная служба на 443 может продолжать работу.

Перед запуском проверьте подпись и контрольную сумму дистрибутива Node.js по [инструкции разработчиков](https://github.com/nodejs/release-keys) и выполните `node --test social-server/server.test.mjs` из корня проекта.

```sh
systemd-analyze verify /etc/systemd/system/soundwave-social.service
systemctl daemon-reload
systemctl enable --now soundwave-social
systemctl is-active soundwave-social
systemctl is-enabled soundwave-social
curl --noproxy '*' --cacert /etc/soundwave-social/authority/ca.crt --fail --max-time 8 "https://${SERVER_IP}:8443/health"
```

Для проверки подставьте действительный IPv4 в SERVER_IP. Успешный ответ содержит `{"ok":true}`. Обновляйте сертификат до истечения срока действия. При сохранении адреса, доверенного центра и корректного SAN новый клиент не требуется. Проверка оставшегося срока на 30 дней вперёд выполняется командой `openssl x509 -in /etc/soundwave-social/server.crt -noout -checkend 2592000`.

## Клиент для закрытой проверки

Задайте при компиляции `SOUNDWAVE_SOCIAL_URL` с адресом HTTPS и портом 8443, `SOUNDWAVE_SOCIAL_CA_DER` с base64 от открытого корневого DER-сертификата, `SOUNDWAVE_INVITE_ONLY=0` и `SOUNDWAVE_PRIVATE_BUILD=1`. Последний параметр отключает предложения обновления из публичного канала. Ключи TLS, пароли и файлы профиля в клиент и репозиторий не входят. Ключи и сертификаты в хранилище доверия Windows устанавливать не требуется.

## Обслуживание

После запуска чата предусмотрите отдельное защищённое хранилище для резервной копии ключа. Не помещайте ключ вместе с экспортом базы, исходниками, приложением или логами. При переносе восстановите соответствующий ключ под именем `<путь к базе>.messages.key` в закрытом каталоге службы до запуска. Службе требуется обычный файл длиной 32 байта, принадлежащий пользователю службы, без дополнительных жёстких ссылок и без прав для группы и остальных.

Если база содержит сообщения, а ключ отсутствует, имеет неверные права или не подходит, чат вернёт 503. Вход и комнаты останутся доступны. Не генерируйте новый ключ поверх старого. Для восстановления остановите службу, верните исходный ключ и запустите службу заново. Без исходного ключа расшифровать историю нельзя.

Перед сменой версии сохраните согласованную копию базы через SQLite Backup API. При включённом WAL простое копирование файла может пропустить изменения. Запускайте из учётной записи root. Копии содержат данные аккаунтов и должны быть защищены наравне с основной базой.

```sh
umask 077
python3 - <<'PY'
import datetime, pathlib, sqlite3
directory = pathlib.Path('/var/backups/soundwave-social')
directory.mkdir(mode=0o700, exist_ok=True)
path = directory / (datetime.datetime.now(datetime.timezone.utc).strftime('%Y%m%dT%H%M%SZ') + '.sqlite')
path.touch(mode=0o600, exist_ok=False)
source = sqlite3.connect('file:/var/lib/soundwave-social/users.sqlite?mode=ro', uri=True)
target = sqlite3.connect(path)
source.backup(target)
assert target.execute('PRAGMA quick_check').fetchone() == ('ok',)
assert not target.execute('PRAGMA foreign_key_check').fetchall()
target.close()
source.close()
PY
```

Переключайте `current` на проверенный каталог атомарно и перезапускайте только `soundwave-social`. При неудачной проверке верните ссылку на предыдущий совместимый каталог. Восстанавливайте базу только при остановленной службе. Сохраните прежнюю базу вместе с файлами WAL и SHM отдельно и не смешивайте их с восстановленным файлом. Верните права 0600 и владельца soundwave-social. Проверьте целостность базы, TLS и вход с изолированной тестовой учётной записью. После перезапуска ведущий создаёт новую комнату.
