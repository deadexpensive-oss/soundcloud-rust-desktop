import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {realpathSync, statSync} from 'node:fs';
import {get} from 'node:https';
import {dirname, extname} from 'node:path';
import {configure} from './runtime.mjs';

function checkHealth({bind, port, tls}) {
  return new Promise((resolve, reject) => {
    const req = get({
      hostname: bind, port, path: '/health', ca: tls.cert, allowPartialTrustChain: true,
      rejectUnauthorized: true, agent: false, signal: AbortSignal.timeout(5000),
    }, res => {
      res.resume();
      res.once('end', () => res.statusCode === 200 ? resolve() : reject(new Error()));
      res.once('error', reject);
    });
    req.once('error', reject);
  });
}

async function start() {
  let service;
  let problem = 'Укажи путь к существующему файлу soundwave.exe.';
  try {
    const lan = process.argv[2] === '--lan';
    const exe = realpathSync(process.argv[lan ? 3 : 2]);
    if (process.argv.length !== (lan ? 4 : 3) || extname(exe).toLowerCase() !== '.exe' || !statSync(exe).isFile()) {
      throw new Error();
    }
    problem = 'Проверь PORT, SOUNDWAVE_DB, SOUNDWAVE_TLS_KEY, SOUNDWAVE_TLS_CERT и SOUNDWAVE_CATALOG_IP.';
    if (lan) problem += ' Для LAN укажи частный IPv4 в SOUNDWAVE_BIND и отключи TRUST_PROXY.';
    const runtime = configure(process.env, lan ? 'lan' : 'local');
    service = runtime.service;
    problem = lan ? 'Не удалось запустить сервер. Проверь IPv4 сетевого адаптера.' : 'Не удалось запустить локальный сервер.';
    service.listen(runtime.port, runtime.bind);
    await once(service, 'listening');
    problem = 'Ошибка HTTPS. Проверь срок действия сертификата и SAN для ' + runtime.bind + '.';
    await checkHealth(runtime);

    const env = {...process.env};
    for (const key of Object.keys(env)) {
      if (/^(PORT|TRUST_PROXY|SOUNDWAVE_(DB|TLS_KEY|TLS_CERT|BIND|CATALOG_IP))$/i.test(key)) delete env[key];
    }
    problem = 'Не удалось запустить soundwave.exe.';
    const child = spawn(exe, [], {cwd: dirname(exe), env, shell: false, stdio: 'ignore'});
    const [code] = await once(child, 'exit');
    process.exitCode = code ?? 1;
  } catch (error) {
    console.error(error.code === 'EADDRINUSE'
      ? 'Порт локального сервера занят. Закрой предыдущий тестовый экземпляр soundwave.'
      : problem);
    process.exitCode = 1;
  } finally {
    if (service?.listening) {
      const closed = once(service, 'close');
      service.close();
      service.closeAllConnections();
      await closed;
    }
  }
}

await start();
