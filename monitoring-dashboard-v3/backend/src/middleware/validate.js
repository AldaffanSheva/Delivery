import { ZodError } from 'zod';

export const validate = (schema, source = 'body') => (req, res, next) => {
  try {
    req[source] = schema.parse(req[source]);
    next();
  } catch (err) {
    if (err instanceof ZodError) {
      const e = new Error('validation failed');
      e.status = 400;
      e.code = 'validation_error';
      e.details = err.errors;
      return next(e);
    }
    next(err);
  }
};
