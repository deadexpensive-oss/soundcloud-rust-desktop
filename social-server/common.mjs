export class ApiError extends Error {
  constructor(status, error, details = {}) {
    super(error);
    this.status = status;
    this.body = {error, ...details};
  }
}

export function fail(status, error, details) {
  throw new ApiError(status, error, details);
}

export function exactFields(value, ...fields) {
  if (!value || typeof value !== 'object' || Array.isArray(value)
      || fields.length !== Object.keys(value).length
      || fields.some(key => !Object.hasOwn(value, key))) {
    fail(400, 'invalid_request');
  }
}
