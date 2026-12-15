import {pathToFileURL} from 'node:url';

// Generate the OpenAPI specification at deploy time. No account IDs or
// credentials need to live in the source tree.
export function spec(functionId, invokerId, rpm = 2) {
  for (const id of [functionId, invokerId]) {
    if (typeof id !== 'string' || !/^[a-z0-9]{20}$/.test(id)) {
      throw new Error('Expected the function ID and the gateway service account ID');
    }
  }
  if (!Number.isInteger(rpm) || rpm < 1 || rpm > 180) throw new Error('Invalid gateway rate');
  function operation(operationId) {
    return {
      operationId,
      'x-yc-apigateway-integration': {
        type: 'cloud_functions',
        function_id: functionId,
        service_account_id: invokerId,
        payload_format_version: '2.0',
      },
      responses: {default: {description: 'SoundCloud OAuth response'}},
    };
  }
  return {
    openapi: '3.0.0',
    info: {title: 'soundwave OAuth', version: '1.0.0'},
    'x-yc-apigateway': {rateLimit: {allRequests: {rpm}}},
    paths: {
      '/v1/config': {get: operation('config')},
      '/v1/exchange': {post: operation('exchange')},
      '/v1/refresh': {post: operation('refresh')},
    },
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [, , fn, invoker, rpm] = process.argv;
  process.stdout.write(JSON.stringify(spec(fn, invoker, Number(rpm ?? 2)), null, 2) + '\n');
}
