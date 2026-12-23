import {configure} from './runtime.mjs';

const {service, port, bind, tls} = configure(process.env);
service.listen(port, bind, () => console.log('soundwave social server', tls ? 'HTTPS' : 'HTTP', bind, port));
for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => service.close());
